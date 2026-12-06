const question = document.getElementById("question");
const clicksend = document.getElementById("clicksend");
const chatMessage = document.getElementById("chatMessage");

//保存聊天记录到浏览器
function saveChats() {
    localStorage.setItem("chats", JSON.stringify(chats));
}

function sendMessage() {
    const text = question.value.trim();

    if (text !== "") {
        if (currentChatId === null) {
            createNewChat();
        }

        // 找到当前聊天
        const currentChat = chats.find(function(chat) {
            return chat.id === currentChatId;
        });

        // 保存用户消息
        currentChat.messages.push("Myself: " + text);

        // 第一条消息作为聊天标题
        if (currentChat.messages.length === 1) {
            currentChat.title = text.slice(0, 20);
        }

        // 保存到浏览器
        saveChats();

        // 更新左侧历史记录
        renderHistory();


        const message = document.createElement("p");
        message.textContent = "Myself:" + text;
        chatMessage.appendChild(message);
        question.value = "";
        chatMessage.scrollTop = chatMessage.scrollHeight;
    }
}

clicksend.addEventListener("click", sendMessage);

question.addEventListener("keydown", function (event) {
    if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        sendMessage();
    }
});


// 获取图片上传按钮对应的 input
const photo = document.getElementById("photo");

// 获取预览区域
const mediaPreview = document.getElementById("mediaPreview");

// 监听图片选择事件
photo.addEventListener("change", function() {

    // 获取用户选择的图片
    const file = photo.files[0];

    // 没有选择文件就结束
    if (!file) {
        return;
    }

    // 创建图片预览
    const img = document.createElement("img");

    // 将图片文件转换成浏览器可以显示的地址
    img.src = URL.createObjectURL(file);

    // 设置图片宽度
    img.style.width = "150px";

    // 添加到预览区域
    mediaPreview.appendChild(img);

});


const videos = document.getElementById("videos");
const videoPreview = document.getElementById("videoPreview");

videos.addEventListener("change", function() {

    const file = videos.files[0];

    if (!file) return;

    const video = document.createElement("video");

    video.src = URL.createObjectURL(file);

    video.controls = true;

    video.width = 400;

    videoPreview.innerHTML = "";

    videoPreview.appendChild(video);

});

//很明显这块漏全都不是自己写的。记得复盘吧嗯对
// 获取语音按钮
const voiceBtn = document.getElementById("voiceBtn");

// 判断浏览器是否支持语音识别
const SpeechRecognition =
    window.SpeechRecognition ||
    window.webkitSpeechRecognition;

if (SpeechRecognition) {

    // 创建语音识别对象
    const recognition = new SpeechRecognition();

    // 设置识别语言为中文
    recognition.lang = "zh-CN";

    // 不使用连续识别
    recognition.continuous = false;

    // 只获取最终识别结果
    recognition.interimResults = false;

    // 点击语音按钮
    voiceBtn.addEventListener("click", function() {

        recognition.start();

        voiceBtn.classList.add("listening");
    });

    // 识别成功
    recognition.onresult = function(event) {

        // 获取识别出来的文字
        const result = event.results[0][0].transcript;

        // 将文字放进输入框
        question.value += result;

    };

    // 语音识别结束
    recognition.onend = function() {

       voiceBtn.classList.remove("listening");

    };

    // 识别出错
    recognition.onerror = function(event) {

        console.log("语音识别错误：", event.error);

        voiceBtn.classList.remove("listening");

    };

} else {

    voiceBtn.disabled = true;

    voiceBtn.textContent = "浏览器不支持语音识别";

}

// 获取按钮和历史记录区域
const historyBtn = document.getElementById("historyBtn");
const chathisorylist = document.getElementById("chathisorylist");

// 点击历史记录按钮
historyBtn.addEventListener("click", function() {

    // 判断当前是否隐藏
    if (chathisorylist.style.display === "block") {

        // 如果已经展开，就收起
        chathisorylist.style.display = "none";

    } else {

        // 如果隐藏，就展开
        chathisorylist.style.display = "block";

    }

});
// const historyData = [
//     "How to learn Python?",
//     "Introduction to AI",
//     "JavaScript learning"
// ];
// historyData.forEach(function(item) {

//     const div = document.createElement("div");

//     div.textContent = item;

//     div.classList.add("history-item");

//     chathisorylist.appendChild(div);

// });

// 获取新建聊天按钮
const newchat = document.getElementById("newchat");

// 获取聊天记录区域
const chatMessages = document.getElementById("chatMessages");

// 点击新建聊天
newchat.addEventListener("click", function() {

    // 清空当前聊天内容
    chatMessages.innerHTML = "";

});
let chats = JSON.parse(localStorage.getItem("chats")) || [];

// 当前正在使用的聊天
let currentChatId = null;

// 创建新聊天
function createNewChat() {

    const chat = {
        id: Date.now(),
        title: "新建对话",
        messages: []
    };

    chats.unshift(chat);

    currentChatId = chat.id;

    // 清空主对话框
    chatMessage.innerHTML = "";

    saveChats();

    renderHistory();
}

// 点击新建聊天按钮
newchat.addEventListener("click", function() {
    createNewChat();
});

// 更新历史记录列表
function renderHistory() {

    chathisorylist.innerHTML = "";

    chats.forEach(function(chat) {

        // 不显示没有消息的聊天
        if (chat.messages.length === 0) return;

        const div = document.createElement("div");

        div.textContent = chat.title;

        div.classList.add("history-item");

        // 点击历史记录，恢复聊天
        div.addEventListener("click", function() {
            openChat(chat.id);
        });

        chathisorylist.appendChild(div);

    });
}

// 打开历史聊天
function openChat(id) {

    const chat = chats.find(function(item) {
        return item.id === id;
    });

    if (!chat) return;

    currentChatId = id;

    chatMessage.innerHTML = "";

    chat.messages.forEach(function(item) {

        const message = document.createElement("p");

        message.textContent = item;

        chatMessage.appendChild(message);

    });

    chatMessage.scrollTop = chatMessage.scrollHeight;
}

// 页面加载时显示已有历史记录
renderHistory();

document.addEventListener("click", function(e) {

    const img = document.createElement("img");

    img.src = "./Pictures/sariel-click.png";

    img.classList.add("click-effect");

    img.style.left = e.clientX + "px";
    img.style.top = e.clientY + "px";

    document.body.appendChild(img);

    setTimeout(() => {
        img.remove();
    }, 600);

});