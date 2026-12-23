import streamlit as st
import os
import agent

DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"

st.set_page_config(page_title="智能搜索报告生成器")
st.title("智能搜索")

if "messages" not in st.session_state:
    st.session_state.messages = []


def find_question(index):
    """往前找这条回答对应的用户问题，用作文件名兜底。"""
    for prev in reversed(st.session_state.messages[:index]):
        if prev["role"] == "user":
            return prev["content"]
    return "报告"


def ai_title(content, fallback):
    """用回答第一行 # 标题当文件名；没写标题就用用户问题兜底。"""
    for line in content.splitlines():
        s = line.strip()
        if s.startswith("#"):
            return s.lstrip("#").strip()[:80] or fallback
        if s:
            break
    return fallback


def export_word(index):
    """把第 index 条回答原样导出为 Word，并把路径记进聊天记录。"""
    content = st.session_state.messages[index]["content"]
    if not content.strip():
        return None
    try:
        agent.last_docx_path = None
        agent.doc_save.invoke({
            "title": ai_title(content, find_question(index)),
            "content": content,
        })
        path = agent.last_docx_path
        if path and os.path.exists(path):
            st.session_state.messages[index]["docx_path"] = path
            return path
    except Exception:
        st.error("导出失败，请稍后再试。")
    return None


for i, msg in enumerate(st.session_state.messages):
    with st.chat_message(msg["role"]):
        st.write(msg["content"])
        if msg["role"] != "assistant":
            continue
        docx_path = msg.get("docx_path")
        if docx_path and os.path.exists(docx_path):
            with open(docx_path, "rb") as f:
                st.download_button(
                    label="下载 Word 文档",
                    data=f.read(),
                    file_name=os.path.basename(docx_path),
                    mime=DOCX_MIME,
                    key=f"dl_{i}",
                    help="导出为可编辑的 **.docx** 文件",
                    icon=":material/download:",
                    type="primary",
                    width="stretch",
                )
        elif st.button(
            "导出为 Word 文档",
            key=f"export_{i}",
            icon=":material/file_download:",
            disabled=not msg["content"].strip(),
        ):
            if export_word(i):
                st.rerun()   # 重画一次，这一轮只留下载按钮

if prompt := st.chat_input("请输入搜索主题..."):
    st.session_state.messages.append({"role": "user", "content": prompt})
    with st.chat_message("user"):
        st.write(prompt)

    with st.chat_message("assistant"):
        status = st.status("agent正在工作中...", expanded=False)

        def token_stream():
            for chunk, meta in agent.agent1.stream(
                {"messages": [{"role": "user", "content": prompt}]},
                stream_mode="messages",
            ):
                if meta.get("langgraph_node") != "model":
                    continue
                content = getattr(chunk, "content", "")
                if isinstance(content, str) and content:
                    yield content
                elif isinstance(content, list):
                    for block in content:
                        if isinstance(block, str) and block:
                            yield block
                        elif isinstance(block, dict) and block.get("type") == "text" and block.get("text"):
                            yield block["text"]

        final_text = st.write_stream(token_stream, cursor="|")
        status.update(label="报告生成完成", state="complete", expanded=False)

    # 只存回答内容，不自动导出；由上面的历史循环给出导出按钮
    st.session_state.messages.append({"role": "assistant", "content": final_text})
    st.rerun()
