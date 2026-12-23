/* 后端桥接脚本：由 bridge_app.py 提供，不在 frontend 目录里。
   Text.html / Text.css / Text.js 保持原样。
   职责：把"发送"接到 /api/chat，把"历史对话"侧栏接到后端的会话记忆，
   并在回答气泡上注入"导出为 Word 文档"按钮，指向 /api/export/{thread_id}。
   图片：从 Text.js 的全局 attachments 读 File → POST /api/upload 落盘 →
   file_id 放进 /api/chat，由后端 agent 调 parse_image 工具解析。
   语音/建议按钮仍是纯前端本地功能，不送给模型；视频暂不支持解析。 */
(() => {
  window.__bridgeVersion = "2026-12-16.2";   // F12 里可自查页面跑的是不是新版桥接脚本
  const composer = document.getElementById("composer");
  const input = document.getElementById("message");
  const box = document.getElementById("messages");
  const welcome = document.getElementById("welcome");
  const status = document.getElementById("status");
  const send = document.getElementById("send");
  const scroll = document.getElementById("scroll");
  const historyList = document.getElementById("history");
  const title = document.getElementById("title");
  const searchBox = document.getElementById("search");
  const newBtn = document.getElementById("new");
  const hint = status.textContent;

  let currentThread = null;
  let sessions = [];

  function bubble(role, text) {
    const el = document.createElement("article");
    el.className = "bubble" + (role === "user" ? " user" : "");
    const who = document.createElement("strong");
    who.textContent = role === "user" ? "你" : "简聊";
    const p = document.createElement("p");
    p.textContent = text;
    el.append(who, p);
    box.append(el);
    scroll.scrollTop = scroll.scrollHeight;
    return p;
  }

  // 导出按钮由桥接层动态注入，不改动 frontend 下任何文件。
  // 后端 /api/export/{thread_id} 直接返回 .docx 附件，浏览器按 download 属性下载。
  function addExportButton(p, threadId) {
    const card = p && p.parentElement;
    if (!card || !threadId || card.querySelector(".wb-export")) return;
    const a = document.createElement("a");
    a.className = "wb-export";
    a.href = "/api/export/" + encodeURIComponent(threadId);
    a.setAttribute("download", "");
    a.textContent = "导出为 Word 文档";
    a.style.cssText = "display:inline-block;margin-top:10px;padding:6px 12px;" +
      "border:1px solid currentColor;border-radius:8px;font-size:12px;" +
      "line-height:1.4;text-decoration:none;cursor:pointer;opacity:.8";
    a.addEventListener("click", () => { status.textContent = "正在导出 Word 文档…"; });
    card.append(a);
  }

  function renderSidebar() {
    const q = (searchBox.value || "").trim().toLowerCase();
    historyList.replaceChildren();
    const matched = sessions.filter((s) => !q || s.title.toLowerCase().includes(q));
    if (!matched.length) {
      const p = document.createElement("p");
      p.textContent = q ? "没有匹配的对话" : "暂无历史对话";
      historyList.append(p);
      return;
    }
    for (const s of matched) {
      const btn = document.createElement("button");
      btn.textContent = s.title;
      btn.title = s.title;
      if (s.id === currentThread) btn.setAttribute("aria-current", "true");
      btn.addEventListener("click", () => openSession(s.id));
      historyList.append(btn);
    }
  }

  async function refreshSessions() {
    try {
      const res = await fetch("/api/history");
      sessions = (await res.json()).sessions || [];
    } catch (_) { /* 后端不可用时保持原列表 */ }
    // Text.js 的 IndexedDB 初始化可能留下这句提示，历史现在由后端提供，去掉误导
    if (status.textContent === "无法读取浏览器历史记录。") status.textContent = hint;
    renderSidebar();
  }

  async function openSession(id) {
    currentThread = id;
    const s = sessions.find((x) => x.id === id);
    title.textContent = s ? s.title : "新建对话";
    welcome.hidden = true;
    box.replaceChildren();
    status.textContent = hint;
    renderSidebar();
    try {
      const res = await fetch("/api/history/" + encodeURIComponent(id));
      const data = await res.json();
      const msgs = data.messages || [];
      const lastAnswer = msgs.map((m, i) => m.role === "assistant" && m.text.trim() ? i : -1)
                             .filter((i) => i >= 0).pop();
      msgs.forEach((m, i) => {
        const p = bubble(m.role, m.text);
        if (i === lastAnswer) addExportButton(p, id);
      });
    } catch (_) {
      status.textContent = "历史记录加载失败";
    }
  }

  function newChat() {
    currentThread = null;
    title.textContent = "新建对话";
    welcome.hidden = false;
    box.replaceChildren();
    status.textContent = hint;
    renderSidebar();
    input.focus();
  }

  // Text.js 顶层的 `let attachments = []` 是 classic script 的全局词法绑定，
  // 本脚本能直接读到里面的 File 对象（点击发送时 Text.js 早已执行完）。
  function selectedFiles() {
    try {
      return (typeof attachments !== "undefined" && Array.isArray(attachments))
        ? attachments.slice() : [];
    } catch (_) { return []; }
  }

  function clearAttachments() {
    const area = document.getElementById("attachments");
    if (area) { area.replaceChildren(); area.hidden = true; }
    try {
      if (typeof attachments !== "undefined" && Array.isArray(attachments)) attachments.length = 0;
    } catch (_) {}
  }

  // bridge.js 自己画的气泡只有 <p>，图片预览得自己插（Text.js 的 render 被挡掉了）
  function showPreviews(p, files) {
    const card = p && p.parentElement;
    if (!card) return;
    for (const f of files) {
      const img = document.createElement("img");
      img.src = URL.createObjectURL(f);
      img.alt = f.name;
      img.style.cssText = "max-width:220px;max-height:180px;display:block;" +
        "margin:8px 0;border-radius:8px";
      card.append(img);
    }
  }

  async function uploadFiles(files) {
    const ids = [];
    for (const f of files) {
      const fd = new FormData();
      fd.append("file", f, f.name);
      const res = await fetch("/api/upload", { method: "POST", body: fd });
      if (!res.ok) throw new Error("图片上传失败（HTTP " + res.status + "）");
      const info = await res.json();
      ids.push(info.file_id);
    }
    return ids;
  }

  async function submitPrompt() {
    const prompt = input.value.trim();
    if (send.disabled) {
      status.textContent = "上一条还在处理中，请稍候再发";
      return;
    }
    const files = selectedFiles();
    const imageFiles = files.filter((f) => (f.type || "").startsWith("image/"));
    if (!prompt && !imageFiles.length) {
      if (files.length) status.textContent = "视频暂不支持解析，请选择图片或输入文字。";
      return;
    }

    welcome.hidden = true;
    const userText = prompt.split("\n")[0].slice(0, 36) || "[图片]";
    showPreviews(bubble("user", prompt || "（图片）"), imageFiles);
    const answer = bubble("assistant", "正在思考…");
    input.value = "";
    send.disabled = true;
    status.textContent = imageFiles.length ? "正在上传图片…" : "agent 正在工作中...";
    try {
      const fileIds = imageFiles.length ? await uploadFiles(imageFiles) : [];
      clearAttachments();          // 上传成功后才清，不再在发送前把文件丢掉
      status.textContent = "agent 正在工作中...";
      const body = { prompt: prompt, file_ids: fileIds };
      if (currentThread) body.thread_id = currentThread;
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body)
      });
      if (!res.ok) throw new Error("HTTP " + res.status);
      if (!res.body) throw new Error("当前浏览器不支持流式响应");

      // NDJSON 流：每行一个事件，delta 边到边显示（start/ping 只用于保活）
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "", full = "", errorMessage = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop();
        for (const line of lines) {
          if (!line.trim()) continue;
          let evt;
          try { evt = JSON.parse(line); } catch (_) { continue; }
          if (evt.delta) {
            full += evt.delta;
            answer.textContent = full;
            scroll.scrollTop = scroll.scrollHeight;
          }
          if (evt.error) errorMessage = evt.error;
          if (evt.done && evt.thread_id) {
            currentThread = evt.thread_id;
            if (title.textContent === "新建对话") title.textContent = userText;
            addExportButton(answer, evt.thread_id);
          }
        }
      }
      if (errorMessage) {
        answer.textContent = full ? full + "\n\n" + errorMessage : errorMessage;
        status.textContent = "请检查后端/账户状态后重试";
      } else {
        answer.textContent = full || "（后端没有返回内容）";
        status.textContent = hint;
      }
      await refreshSessions();
    } catch (err) {
      answer.textContent = "请求失败：" + err.message;
      status.textContent = "请确认后端服务已启动（/api/chat）";
    } finally {
      send.disabled = false;
      scroll.scrollTop = scroll.scrollHeight;
      input.focus();
    }
  }

  // defer 顺序早于 Text.js，先注册；stopImmediatePropagation 挡掉演示模式的 demoReply
  composer.addEventListener("submit", (event) => {
    event.preventDefault();
    event.stopImmediatePropagation();
    submitPrompt();
  });

  // Enter 兜底：不依赖 Text.js 的 requestSubmit()，捕获阶段先处理并阻止它重复提交。
  // isComposing / keyCode 229 仍然跳过（中文输入法上屏那次 Enter 不算发送，这是前端既定设计）。
  input.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    submitPrompt();
  }, true);

  // 系统文件选择框弹不出来时的兜底：把图片拖进输入区，或截图后 Ctrl+V 粘贴。
  // 依旧不改 frontend，只是往 Text.js 顶层的全局 attachments 里塞 File，
  // 后面的 uploadFiles() / submitPrompt() 完全复用同一条上传+解析链路。
  function acceptFiles(list) {
    const images = Array.from(list || []).filter((f) => (f.type || "").startsWith("image/"));
    if (!images.length) return 0;
    try {
      if (typeof attachments === "undefined" || !Array.isArray(attachments)) return 0;
      attachments.push(...images);
      if (typeof renderAttachments === "function") renderAttachments();
    } catch (_) { return 0; }
    return images.length;
  }

  composer.addEventListener("dragover", (e) => {
    if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes("Files")) e.preventDefault();
  });
  composer.addEventListener("drop", (e) => {
    if (!e.dataTransfer || !e.dataTransfer.files.length) return;
    e.preventDefault();
    const n = acceptFiles(e.dataTransfer.files);
    if (n) status.textContent = `已添加 ${n} 张图片，点发送即可上传并解析`;
  });
  document.addEventListener("paste", (e) => {
    const n = acceptFiles(e.clipboardData && e.clipboardData.files);
    if (n) {
      e.preventDefault();
      status.textContent = `已粘贴 ${n} 张图片，点发送即可上传并解析`;
    }
  });

  // Text.js 执行完后再接管侧栏相关入口（捕获阶段先执行，挡住它自己的演示逻辑）
  window.addEventListener("DOMContentLoaded", () => {
    window.renderHistory = renderSidebar;   // Text.js 的 loadHistory 完成后也会调用它
    newBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      newChat();
    }, true);
    searchBox.addEventListener("input", (e) => {
      e.stopImmediatePropagation();
      renderSidebar();
    }, true);
    refreshSessions();
  });
})();
