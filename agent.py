import asyncio
import base64
import json
import logging
import re
import urllib.request
from dotenv import load_dotenv
load_dotenv()

import os
from pathlib import Path

from langchain_tavily import TavilySearch
from langchain.chat_models import init_chat_model
from langchain.tools import tool
from langchain.agents import create_agent
from langgraph.checkpoint.memory import InMemorySaver
from docx import Document

logger = logging.getLogger(__name__)
logger.setLevel(logging.INFO)
if not logger.handlers:
    formatter = logging.Formatter("%(asctime)s - %(levelname)s - %(message)s")

    file_handler = logging.FileHandler("app.log", encoding="utf-8")
    file_handler.setFormatter(formatter)
    stream_handler = logging.StreamHandler()
    stream_handler.setFormatter(formatter)

    logger.addHandler(file_handler)
    logger.addHandler(stream_handler)

last_docx_path = None

# ---- 图片解析（应用层的上传目录 + 百炼兼容接口的视觉模型，主模型仍是纯文本 DeepSeek）----
UPLOAD_DIR = Path(__file__).parent / "uploads"
UPLOAD_DIR.mkdir(exist_ok=True)
VISION_MODEL = os.getenv("VISION_MODEL") or "qwen3-vl-plus"
VISION_BASE_URL = (os.getenv("DASHSCOPE_BASE_URL") or "").rstrip("/")
VISION_API_KEY = os.getenv("DASHSCOPE_API_KEY") or ""
IMAGE_MIME = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
              ".webp": "image/webp", ".gif": "image/gif", ".bmp": "image/bmp"}
MAX_DESCRIBE_CHARS = 4000        # 描述文本会进 messages/checkpointer，别让它吃太多 token


def _describe_image_sync(file_id: str) -> str:
    """按 file_id 找到已落盘的图片，调视觉模型转成纯文本描述。"""
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", file_id or ""):
        return "图片编号无效，无法解析。"
    hits = [p for p in UPLOAD_DIR.glob(file_id + ".*") if p.is_file()]
    if not hits:
        return f"没有找到编号 {file_id} 对应的图片文件，无法解析。"
    path = hits[0]
    try:
        data_url = ("data:" + IMAGE_MIME.get(path.suffix.lower(), "image/png")
                    + ";base64," + base64.b64encode(path.read_bytes()).decode())
        body = {
            "model": VISION_MODEL,
            "messages": [{"role": "user", "content": [
                {"type": "image_url", "image_url": {"url": data_url}},
                {"type": "text", "text": "请客观描述这张图片的内容，并逐字输出图中所有可辨认的文字。"
                                         "只输出描述和文字本身，不要推测、不要添加解释。"},
            ]}],
            "max_tokens": 1200,
        }
        req = urllib.request.Request(
            VISION_BASE_URL + "/chat/completions",
            data=json.dumps(body, ensure_ascii=False).encode("utf-8"),
            headers={"Authorization": "Bearer " + VISION_API_KEY,
                     "Content-Type": "application/json"},
        )
        with urllib.request.urlopen(req, timeout=40) as resp:
            out = json.load(resp)
        text = (out["choices"][0]["message"]["content"] or "").strip()
        logger.info(f"图片解析完成：file_id={file_id}, 描述 {len(text)} 字")
        return "图片内容（视觉模型解析结果，供你作答参考）：\n" + text[:MAX_DESCRIBE_CHARS]
    except Exception as e:
        logger.error(f"图片解析失败：file_id={file_id}, {type(e).__name__}: {e}")
        return f"图片解析失败：{type(e).__name__}: {str(e)[:200]}"


@tool
async def parse_image(file_id: str) -> str:
    """读取用户上传的图片，返回图片内容的文字描述与图中文字（OCR），供后续回答使用。
    当用户消息中出现 file_id 时，必须先调用本工具再作答，不要声称没有收到图片。
    :param file_id: 上传接口 /api/upload 返回的文件编号
    """
    return await asyncio.to_thread(_describe_image_sync, file_id)


try:
    web_search = TavilySearch(
        max_results=5,
        auto_parameters=True,
        search_depth="basic",
    )
    logger.info("Tavily 搜索工具初始化成功")
except Exception as e:
    logger.error(f"Tavily 搜索工具初始化失败：{e}")
    raise RuntimeError(f"Tavily 搜索工具初始化失败：{e}")

try:
    model = init_chat_model(
        model="deepseek-flash",
        model_provider="openai",
        base_url=os.getenv("DEEPSEEK_BASE_URL"),
        api_key=os.getenv("DEEPSEEK_API_KEY"),
    )
    logger.info("DeepSeek 模型初始化成功")
except Exception as e:
    logger.error(f"DeepSeek 模型初始化失败：{e}")
    raise RuntimeError(f"DeepSeek 模型初始化失败：{e}")


@tool
def doc_save(title: str, content: str):
    """
    把回答文本导出为 Word 文档
    :param title: AI 总结的标题，用于生成文件名
    :param content: 报告正文
    :return: 导出结果说明
    """
    global last_docx_path
    try:
        doc = Document()
        doc.add_paragraph(content)
        safe_title = "".join(c for c in title if c not in r'\/:*?"<>|').strip()[:80].strip() or "result"
        out = os.path.join(os.path.dirname(__file__), f"{safe_title}.docx")
        doc.save(out)
        last_docx_path = out
        logger.info(f"Word 文档保存成功：{out}")
        return f"已导出 Word 文档：{out}"
    except PermissionError:
        msg = "保存失败：没有文件写入权限"
        logger.warning(msg)
        return msg
    except OSError as e:
        msg = f"保存失败：文件系统异常 {e}"
        logger.error(msg)
        return msg
    except Exception as e:
        msg = f"导出 Word 未知异常：{e}"
        logger.error(msg)
        return msg

try:
    PROMPT_PATH = Path(__file__).parent / "system_prompt"
    system_prompt = PROMPT_PATH.read_text(encoding="utf-8")
    logger.info("system_prompt 读取成功")
except FileNotFoundError:
    err_msg = "system_prompt 文件找不到，请确认文件在同目录"
    logger.error(err_msg)
    raise RuntimeError(err_msg)
except UnicodeDecodeError:
    err_msg = "system_prompt 编码错误，必须是 utf-8"
    logger.error(err_msg)
    raise RuntimeError(err_msg)
except Exception as e:
    err_msg = f"读取提示词文件失败：{e}"
    logger.error(err_msg)
    raise RuntimeError(err_msg)

checkpointer = InMemorySaver()
try:
    agent1 = create_agent(
        model=model,
        tools=[web_search, doc_save, parse_image],
        system_prompt=system_prompt,
        checkpointer=checkpointer,
    )
    logger.info("带记忆的 Agent 创建完成")
except Exception as e:
    logger.error(f"创建 Agent 失败：{e}")
    raise RuntimeError(f"创建 Agent 失败：{e}")


