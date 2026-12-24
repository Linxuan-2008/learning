const message = document.getElementById("message");
const historyList = document.getElementById("history");
const messages = document.getElementById("messages");
const noticeEl = document.getElementById("status");
const hint = noticeEl.textContent;
const speechEngine = window.SpeechRecognition || window.webkitSpeechRecognition;

let conversations = [];
let currentId = null;
let attachments = [];
let mediaUrls = [];
let recognition;
let saving = false;

const database = new Promise(function (resolve, reject) {
  const request = indexedDB.open("jianliao", 1);
  request.onupgradeneeded = function () {
    request.result.createObjectStore("conversations", { keyPath: "id" });
  };
  request.onsuccess = function () { resolve(request.result); };
  request.onerror = function () { reject(request.error); };
});

async function withStore(mode, operation) {
  const db = await database;
  return new Promise(function (resolve, reject) {
    const transaction = db.transaction("conversations", mode);
    const request = operation(transaction.objectStore("conversations"));
    transaction.oncomplete = function () { resolve(request.result); };
    transaction.onabort = function () { reject(transaction.error); };
  });
}

function create(tag, content) {
  const element = document.createElement(tag);
  if (content) element.textContent = content;
  return element;
}

function switchChat(id) {
  if (saving) return;
  recognition?.abort();
  recognition = null;
  document.getElementById("voice").classList.remove("recording");
  document.getElementById("voice").textContent = "语音输入";
  currentId = id;
  attachments = [];
  message.value = "";
  noticeEl.textContent = hint;
  render();
  if (id === null) message.focus();
}

function renderHistory() {
  // 【拆开版】原链式：document.getElementById("search").value.trim().toLowerCase()
  const searchInput = document.getElementById("search");
  const rawText = searchInput.value;
  const trimmedText = rawText.trim();
  const query = trimmedText.toLowerCase();
  const matches = conversations.filter(function ({ title, messages }) {
    return title.toLowerCase().includes(query) || messages.some(function ({ text, files }) {
      return text.toLowerCase().includes(query) || files.some(function (file) {
        return file.name.toLowerCase().includes(query);
      });
    });
  });

  historyList.replaceChildren();
  if (!matches.length) {
    historyList.append(create("p", query ? "没有匹配的对话" : "暂无历史对话"));
    return;
  }
  for (const chat of matches) {
    const button = create("button", chat.title);
    button.title = chat.title;
    if (chat.id === currentId) button.classList.add("active");
    button.addEventListener("click", function () { switchChat(chat.id); });
    historyList.append(button);
  }
}

function renderAttachments() {
  const list = document.getElementById("attachments");
  list.hidden = !attachments.length;
  list.replaceChildren();
  for (const file of attachments) {
    const button = create("button", file.name + " ×");
    button.type = "button";
    button.title = file.name;
    button.addEventListener("click", function () {
      if (saving) return;
      attachments = attachments.filter(function (item) { return item !== file; });
      renderAttachments();
    });
    list.append(button);
  }
}

function render() {
  const chat = conversations.find(function ({ id }) { return id === currentId; });
  document.getElementById("title").textContent = chat?.title || "新建对话";
  document.getElementById("welcome").hidden = Boolean(chat);
  messages.replaceChildren();
  for (const url of mediaUrls) URL.revokeObjectURL(url);
  mediaUrls = [];

  for (const entry of chat?.messages || []) {
    const bubble = create("article");
    bubble.className = "bubble " + entry.role;
    bubble.append(create("strong", entry.role === "user" ? "你" : "简聊"));
    if (entry.text) bubble.append(create("p", entry.text));
    for (const file of entry.files) {
      const isImage = file.type.startsWith("image/");
      const media = create(isImage ? "img" : "video");
      const url = URL.createObjectURL(file);
      mediaUrls.push(url);
      media.src = url;
      if (isImage) media.alt = file.name;
      else {
        media.controls = true;
        media.playsInline = true;
        media.preload = "metadata";
      }
      media.addEventListener("error", function () {
        media.replaceWith(create("p", "无法预览附件 " + file.name));
      });
      bubble.append(media);
    }
    messages.append(bubble);
  }
  renderHistory();
  renderAttachments();
  const scroll = document.getElementById("scroll");
  scroll.scrollTop = scroll.scrollHeight;
}

async function loadHistory() {
  try {
    // 【拆开版】原链式：(await withStore(...)).sort(...)
    const allChats = await withStore("readonly", function (store) { return store.getAll(); });
    allChats.sort(function (a, b) { return b.updated - a.updated; });
    conversations = allChats;
    renderHistory();
  } catch {
    noticeEl.textContent = "无法读取浏览器历史记录。";
  }
}

const ready = loadHistory();

function demoReply(text, files) {
  if (text.includes("待办")) return "把待办事项发给我。你可以按截止时间列出任务，再标记需要优先处理的事项。";
  if (text.includes("邀请")) return "请告诉我活动名称、日期、地点和邀请对象。邀请可以从一句问候开始，再说明活动安排和报名方式。";
  if (text.includes("计划")) return "可以先明确项目目标，再列出阶段、交付物和完成时间。你想规划什么项目？";
  if (files.length) return "已收到 " + files.length + " 个附件。你可以在对话中预览这些文件。";
  return "已收到你的消息。你可以补充背景，或试试整理待办、撰写邀请和梳理计划。";
}

// 调用 Flask 后端；后端没启动时自动退回假回复，页面不会崩
async function askBackend(text, files) {
  try {
    const res = await fetch("http://localhost:8000/ask", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text })
    });
    const data = await res.json();
    return data.answer;
  } catch {
    return demoReply(text, files);
  }
}

document.getElementById("composer").addEventListener("submit", async function (event) {
  event.preventDefault();
  const text = message.value.trim();
  if (saving || (!text && !attachments.length)) return;
  if (recognition) {
    noticeEl.textContent = "请结束语音输入，等待转写完成后再发送。";
    return;
  }

  saving = true;
  document.getElementById("send").disabled = true;
  message.readOnly = true;
  try {
    await ready;
    const previous = conversations.find(function ({ id }) { return id === currentId; });
    // 【拆开版】原链式：Math.random().toString(36).slice(2) 与 .split("\n")[0].slice(0, 36)
    const randomValue = Math.random();
    const randomText = randomValue.toString(36);
    const randomPart = randomText.slice(2);
    const titleText = text || attachments[0].name;
    const titleFirstLine = titleText.split("\n")[0];
    const shortTitle = titleFirstLine.slice(0, 36);
    const chat = {
      id: previous?.id || Date.now() + "-" + randomPart,
      title: previous?.title || shortTitle,
      updated: Date.now(),
      messages: [
        ...(previous?.messages || []),
        { role: "user", text, files: attachments.slice() },
        { role: "assistant", text: await askBackend(text, attachments), files: [] }
      ]
    };
    await withStore("readwrite", function (store) { return store.put(chat); });
    conversations = [chat, ...conversations.filter(function ({ id }) { return id !== chat.id; })];
    currentId = chat.id;
    attachments = [];
    message.value = "";
    noticeEl.textContent = hint;
    render();
  } catch {
    noticeEl.textContent = "消息未保存。请检查浏览器存储空间，或移除较大的附件后重试。";
  } finally {
    saving = false;
    document.getElementById("send").disabled = false;
    message.readOnly = false;
  }
});

for (const kind of ["image", "video"]) {
  const input = document.getElementById(kind);
  document.getElementById(kind + "-button").addEventListener("click", function () {
    if (!saving) input.click();
  });
  input.addEventListener("change", function () {
    if (saving) return;
    const files = Array.from(input.files);
    const valid = files.filter(function (file) {
      return file.size > 0 && file.type.startsWith(kind + "/");
    });
    attachments.push(...valid);
    noticeEl.textContent = valid.length === files.length ? hint : "已跳过空文件或格式不匹配的文件。";
    input.value = "";
    renderAttachments();
  });
}

document.getElementById("voice").addEventListener("click", function () {
  if (saving) return;
  if (!speechEngine) {
    noticeEl.textContent = "当前浏览器不支持语音转文字，可使用键盘听写功能。";
    return;
  }
  const button = document.getElementById("voice");
  if (recognition) {
    recognition.stop();
    return;
  }

  const session = new speechEngine();
  session.lang = "zh-CN";
  session.onresult = function ({ results, resultIndex }) {
    if (recognition !== session) return;
    // 【拆开版】原链式：Array.from(results).slice(...).filter(...).map(...).join("")
    const allResults = Array.from(results);
    const newResults = allResults.slice(resultIndex);
    const finalResults = newResults.filter(function (result) { return result.isFinal; });
    const texts = finalResults.map(function (result) { return result[0].transcript; });
    const transcript = texts.join("");
    if (transcript) message.value += (message.value ? " " : "") + transcript;
  };
  session.onerror = function ({ error }) {
    if (recognition !== session) return;
    noticeEl.textContent = error === "not-allowed"
      ? "请允许浏览器使用麦克风后重试。"
      : "语音识别未完成，请重试或直接输入文字。";
  };
  session.onend = function () {
    if (recognition !== session) return;
    recognition = null;
    if (noticeEl.textContent === "正在聆听…") noticeEl.textContent = hint;
    button.classList.remove("recording");
    button.textContent = "语音输入";
  };
  try {
    recognition = session;
    session.start();
    noticeEl.textContent = "正在聆听…";
    button.classList.add("recording");
    button.textContent = "结束语音";
  } catch {
    recognition = null;
    noticeEl.textContent = "无法启动麦克风，请检查浏览器权限。";
  }
});

document.getElementById("search").addEventListener("input", renderHistory);
document.getElementById("new").addEventListener("click", function () { switchChat(null); });
message.addEventListener("keydown", function (event) {
  if (event.key !== "Enter" || event.shiftKey || event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  document.getElementById("composer").requestSubmit();
});
for (const button of document.querySelectorAll("[data-prompt]")) {
  button.addEventListener("click", function () {
    if (saving) return;
    message.value = button.dataset.prompt;
    message.focus();
  });
}
