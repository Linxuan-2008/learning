"""前后端桥接服务：不修改 frontend 下任何文件，也不改 app.py。

启动：outputs/.venv/Scripts/python.exe bridge_app.py
访问：http://localhost:8000/

原理：磁盘上的 Text.html 保持原样，只在 HTTP 响应里插入一个由后端提供的
/bridge.js 脚本标签；该脚本接管发送、历史侧栏并请求 /api/*。

两套记忆用同一个 thread_id 关联：
  - agent.py 里的 InMemorySaver(checkpointer) 负责模型上下文记忆
  - 这里的 SESSIONS 负责给前端侧栏列举/回显会话（checkpointer 没有列举接口）
两者都在进程内存里，服务重启后清空。

余额不足兜底：发请求前快速查 DeepSeek 余额；异常统一转成流里的中文提示，
由 bridge.js 显示成气泡，避免预览面板等待过久断连后出现 "Failed to fetch"。

流式输出：/api/chat 返回 NDJSON（每行一个 JSON 事件：start / delta / error / done），
bridge.js 用 res.body.getReader() 边读边把 delta 追加到气泡里。

图片链路：bridge.js 把 File POST 到 /api/upload 落盘 → 拿到 file_id 放进 /api/chat，
chat_stream 把编号拼成纯文本消息 → agent1 按 system_prompt 调 agent.parse_image，
工具用百炼视觉模型把图片转成文字回填 messages。全程 messages 里只有字符串。
"""
import asyncio
import json
import os
import re
import time
import urllib.request
import uuid
from pathlib import Path

from fastapi import FastAPI, File, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, HTMLResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

import agent
from agent import agent1

ROOT = Path(__file__).resolve().parent
FRONTEND = ROOT.parent / "frontend"          # qwq/frontend
BRIDGE_JS = ROOT / "bridge.js"
SESSIONS_FILE = ROOT / "sessions.json"
DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
UPLOAD_DIR = agent.UPLOAD_DIR                # outputs/uploads，与 agent.parse_image 共用
MAX_UPLOAD_BYTES = 10 * 1024 * 1024         # 单张图片上限 10MB

# thread_id -> {"title", "updated", "messages": [{"role", "text"}]}
# 落盘保存，避免服务重启后侧栏历史被清空（模型上下文仍由 InMemorySaver 负责，只在内存里）
def load_sessions() -> dict[str, dict]:
    try:
        return json.loads(SESSIONS_FILE.read_text(encoding="utf-8"))
    except Exception:
        return {}


def save_sessions_sync() -> None:
    try:
        SESSIONS_FILE.write_text(json.dumps(SESSIONS, ensure_ascii=False, indent=2),
                                 encoding="utf-8")
    except OSError:
        pass


SESSIONS: dict[str, dict] = load_sessions()


def ai_title(content: str, fallback: str) -> str:
    """与 app.py 一致：用回答第一行 # 标题当文件名，没写标题就用会话标题兜底。"""
    for line in content.splitlines():
        s = line.strip()
        if s.startswith("#"):
            return s.lstrip("#").strip()[:80] or fallback
        if s:
            break
    return fallback

# 余额低于这个值就直接提示，避免等 70+ 秒才被 402 拒绝（可按需要调整）
MIN_BALANCE = 0.3          # CNY
# 流式输出不再做整体超时（会截断长报告）；生成器一开头就推 start 事件发响应头，
# 之后靠逐块 delta 保活，避免预览面板因"等不到响应"而断连。


def check_balance_sync() -> tuple[bool, str]:
    """同步查 DeepSeek 余额；查询失败时不拦截，交给后面的异常兜底。"""
    base = (os.getenv("DEEPSEEK_BASE_URL") or "").rstrip("/")
    key = os.getenv("DEEPSEEK_API_KEY") or ""
    if not base or not key:
        return True, ""
    url = base.split("/v1")[0] + "/user/balance"
    try:
        req = urllib.request.Request(url, headers={"Authorization": "Bearer " + key})
        with urllib.request.urlopen(req, timeout=3) as resp:
            data = json.load(resp)
        infos = data.get("balance_infos") or []
        cny = next((float(i.get("total_balance", 0)) for i in infos
                    if i.get("currency") == "CNY"), None)
        if not data.get("is_available", True):
            amount = f"（当前余额 {max(cny, 0):.2f} 元）" if cny is not None else ""
            return False, (f"⚠️ DeepSeek 账户余额不足{amount}，账户已不可用："
                           "请充值或更换 API Key 后重试。")
        if cny is not None and cny < MIN_BALANCE:
            return False, (f"⚠️ DeepSeek 账户余额不足：当前 {cny:.2f} 元，"
                           f"低于 {MIN_BALANCE:.2f} 元。联网搜索/长报告类请求会返回 "
                           f"402 Insufficient Balance，请充值后再试。")
    except Exception:
        pass
    return True, ""


def friendly_error(exc: Exception) -> str:
    """把后端异常转成前端能直接显示的中文提示（bridge.js 会把 answer 显示成气泡）。"""
    text = f"{type(exc).__name__}: {exc}"
    low = text.lower()
    if "402" in text or "insufficient balance" in low or "insufficient_balance" in low:
        return ("⚠️ DeepSeek 账户余额不足（402 Insufficient Balance），本次请求未完成。"
                "请充值或更换 API Key 后重试。")
    if isinstance(exc, asyncio.TimeoutError):
        return "⚠️ 后端等待超时：联网搜索或模型响应过慢，请稍后重试。"
    return f"⚠️ 后端出错：{type(exc).__name__}: {str(exc)[:200]}"

app = FastAPI()

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


class QueryReq(BaseModel):
    prompt: str
    thread_id: str | None = None
    file_ids: list[str] = []          # /api/upload 落盘后返回的文件编号


def ndjson(obj: dict) -> str:
    return json.dumps(obj, ensure_ascii=False) + "\n"


def text_of(chunk) -> str:
    """从 LangChain 的 message chunk 里取出文本（兼容 str 与 list[dict] 两种 content）。"""
    content = getattr(chunk, "content", "")
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for block in content:
            if isinstance(block, str):
                parts.append(block)
            elif isinstance(block, dict) and block.get("type") == "text":
                parts.append(block.get("text") or "")
        return "".join(parts)
    return ""


async def chat_stream(req: QueryReq, thread_id: str):
    # 立刻推一行，让响应头发出去，浏览器不用干等第一个 token
    yield ndjson({"start": True})

    # 1) 快速预检余额：不足时秒级返回明确提示，不再等 70+ 秒后 402
    ok, hint = await asyncio.to_thread(check_balance_sync)
    if not ok:
        yield ndjson({"error": hint})
        return

    # 图片不塞二进制，只把编号拼成一句文本；模型按 system_prompt 的图片规则
    # 自己调 agent.parse_image，工具返回的文字描述再进 messages / checkpointer。
    file_ids = [f for f in req.file_ids if re.fullmatch(r"[A-Za-z0-9_-]{1,64}", f or "")]
    prompt = req.prompt.strip()
    if file_ids:
        head = (f"用户上传了 {len(file_ids)} 张图片（file_id="
                + ", ".join(file_ids) + "）。请先调用 parse_image 解析每一张图片，再结合下面的问题作答。")
        prompt = head + "\n用户问题：" + (prompt or "请描述并解读这些图片。")

    # checkpointer 要求 config 里带 thread_id，否则 ValueError
    config = {"configurable": {"thread_id": thread_id}}
    full: list[str] = []
    try:
        async for chunk, meta in agent1.astream(
            {"messages": [{"role": "user", "content": prompt}]},
            stream_mode="messages",
            config=config,
        ):
            # 只要模型节点吐出的正文 token，工具调用/工具结果不进气泡
            if meta.get("langgraph_node") != "model":
                continue
            delta = text_of(chunk)
            if delta:
                full.append(delta)
                yield ndjson({"delta": delta})
    except Exception as exc:
        yield ndjson({"error": friendly_error(exc)})
        return

    answer = "".join(full)
    if not answer.strip():
        yield ndjson({"error": "⚠️ 模型没有返回文本内容，请稍后重试。"})
        return

    # 流结束后再把完整一问一答记进历史（失败请求不污染侧栏）
    # 图片本身只留在 uploads 目录，历史里存文字占位，不把 base64 写进 sessions.json
    user_text = req.prompt.strip() or f"[图片 x{len(file_ids)}]"
    session = SESSIONS.setdefault(thread_id, {
        "title": user_text.split("\n")[0][:36] or "新建对话",
        "updated": time.time(),
        "messages": [],
    })
    session["messages"].append({"role": "user", "text": user_text})
    session["messages"].append({"role": "assistant", "text": answer})
    session["updated"] = time.time()
    await asyncio.to_thread(save_sessions_sync)
    yield ndjson({"done": True, "thread_id": thread_id})


@app.post("/api/upload")
async def upload_image(file: UploadFile = File(...)):
    """把浏览器选中的图片落到 outputs/uploads/，只返回 file_id 给前端。

    agent.parse_image 只能按编号读磁盘上的文件，所以上传必须发生在模型调用之前。
    """
    suffix = Path(file.filename or "").suffix.lower()
    if suffix not in agent.IMAGE_MIME:
        return Response("只支持图片文件（png/jpg/jpeg/webp/gif/bmp）", status_code=400,
                        media_type="text/plain; charset=utf-8")
    raw = await file.read()
    if not raw:
        return Response("文件内容为空", status_code=400, media_type="text/plain; charset=utf-8")
    if len(raw) > MAX_UPLOAD_BYTES:
        return Response("图片超过 10MB，请压缩后重试", status_code=413,
                        media_type="text/plain; charset=utf-8")
    file_id = uuid.uuid4().hex[:16]
    (UPLOAD_DIR / (file_id + suffix)).write_bytes(raw)
    return {"file_id": file_id, "name": file.filename, "size": len(raw)}


@app.post("/api/chat")
async def chat(req: QueryReq):
    thread_id = req.thread_id or str(uuid.uuid4())
    return StreamingResponse(
        chat_stream(req, thread_id),
        media_type="application/x-ndjson; charset=utf-8",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@app.get("/api/history")
async def history():
    return {"sessions": [
        {"id": tid, "title": s["title"], "updated": s["updated"]}
        for tid, s in sorted(SESSIONS.items(), key=lambda kv: -kv[1]["updated"])
    ]}


@app.get("/api/history/{thread_id}")
async def history_detail(thread_id: str):
    return {"messages": SESSIONS.get(thread_id, {}).get("messages", [])}


@app.get("/api/export/{thread_id}")
async def export_word(thread_id: str):
    """把某个会话最后一条回答导出成 .docx 并直接作为附件下载。

    等价于 app.py(Streamlit) 里 export_word() + st.download_button 那一环：
    模型按 system_prompt 只负责写出 Markdown 正文（第一行 # 标题用于文件名），
    导出由应用层调用 agent.doc_save 完成，模型自己不会也不该调这个工具。
    """
    session = SESSIONS.get(thread_id)
    if not session:
        return Response("会话不存在", status_code=404, media_type="text/plain; charset=utf-8")
    content = next((m["text"] for m in reversed(session["messages"])
                    if m["role"] == "assistant" and m["text"].strip()), "")
    if not content:
        return Response("该会话没有可导出的回答", status_code=404,
                        media_type="text/plain; charset=utf-8")
    try:
        agent.last_docx_path = None
        agent.doc_save.invoke({
            "title": ai_title(content, session["title"]),
            "content": content,
        })
        path = agent.last_docx_path
        if not path or not Path(path).is_file():
            return Response("导出失败：未生成文件", status_code=500,
                            media_type="text/plain; charset=utf-8")
        return FileResponse(path, filename=Path(path).name, media_type=DOCX_MIME)
    except Exception as exc:
        return Response(f"导出失败：{exc}", status_code=500,
                        media_type="text/plain; charset=utf-8")


# 页面与桥接脚本都不允许缓存：旧的 bridge.js 会静默丢弃附件、不发 /api/upload
NO_STORE = {"Cache-Control": "no-store, must-revalidate"}


def index_html() -> str:
    html = (FRONTEND / "Text.html").read_text(encoding="utf-8")
    original = '<script src="Text.js" defer></script>'
    # 用文件修改时间做版本号，脚本一更新，刷新页面必然拿到新 URL
    version = str(BRIDGE_JS.stat().st_mtime_ns)
    return html.replace(original,
                        f'<script src="/bridge.js?v={version}" defer></script>\n' + original, 1)


@app.get("/", response_class=HTMLResponse)
@app.get("/Text.html", response_class=HTMLResponse)
async def index():
    return HTMLResponse(index_html(), headers=NO_STORE)


@app.get("/bridge.js")
async def bridge():
    return Response(BRIDGE_JS.read_text(encoding="utf-8"),
                    media_type="application/javascript; charset=utf-8",
                    headers=NO_STORE)


# 放最后，避免盖住上面的 /、/bridge.js、/api/*
app.mount("/", StaticFiles(directory=FRONTEND), name="frontend")


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="0.0.0.0", port=8000)
