const express = require('express');
const axios = require('axios');
const app = express();

// Middleware to parse incoming JSON bodies
app.use(express.json());

// 🔐 Secret Environment Variables (Configured in Render)
const FIREBASE_URL = process.env.FIREBASE_URL; 
const FIREBASE_SECRET = process.env.FIREBASE_SECRET; 
const TELEGRAM_TOKEN = process.env.TELEGRAM_TOKEN;
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID;

// Utility function to securely update Firebase
async function updateFirebase(path, payload) {
    const url = `${FIREBASE_URL}/${path}.json?auth=${FIREBASE_SECRET}`;
    await axios.patch(url, payload);
}

// Health Check
app.get('/', (req, res) => {
    res.send('DPMods Secure Backend is Live 🟢');
});

// ========================================================
// 📱 ANDROID API: CHECK STATUS
// ========================================================
app.get('/api/check', async (req, res) => {
    const { hwid } = req.query;
    if (!hwid) return res.status(400).json({ error: "Missing HWID" });

    try {
        let worldTime = Math.floor(Date.now() / 1000);
        try {
            const timeRes = await axios.get('https://worldtimeapi.org/api/timezone/Etc/UTC', { timeout: 2000 });
            worldTime = timeRes.data.unixtime;
        } catch (e) { /* fallback to server time */ }

        const appStatusRes = await axios.get(`${FIREBASE_URL}/App_Status.json?auth=${FIREBASE_SECRET}`);
        const appStatus = appStatusRes.data || {};

        if (appStatus.Maintenance) return res.json({ status: "Maintenance", message: "SERVER UNDER MAINTENANCE!" });

        const deviceRes = await axios.get(`${FIREBASE_URL}/Approvals/${hwid.toUpperCase()}.json?auth=${FIREBASE_SECRET}`);
        const deviceData = deviceRes.data;

        if (!deviceData) return res.json({ status: "Unrecognized", message: "DEVICE NOT RECOGNIZED" });

        const { Status, Expiry } = deviceData;

        if (Status === "Pending") return res.json({ status: "Pending", message: "WAITING FOR ADMIN APPROVAL..." });
        if (Status === "Dismissed") return res.json({ status: "Dismissed", message: "REQUEST REJECTED BY ADMIN" });
        if (Status === "Approved") {
            if (Expiry !== 0 && worldTime > Expiry) return res.json({ status: "Expired", message: "APPROVAL EXPIRED!" });
            return res.json({ status: "Approved", message: "Authorization Successful!", expiry: Expiry });
        }

        return res.json({ status: "Unrecognized", message: "DEVICE NOT RECOGNIZED" });
    } catch (error) {
        return res.status(500).json({ error: "Database error" });
    }
});

// ========================================================
// 📱 ANDROID API: REQUEST ACCESS
// ========================================================
app.post('/api/request', async (req, res) => {
    const { hwid, model } = req.body;
    if (!hwid || !model) return res.status(400).json({ error: "Missing parameters" });

    const cleanHwid = hwid.toUpperCase();

    try {
        // 1. Create Pending Entry in Firebase
        await updateFirebase(`Approvals/${cleanHwid}`, {
            Status: "Pending",
            DeviceName: model,
            Expiry: 0
        });

        // 2. Send Telegram Keyboard
        const message = `🚨 *NEW PANEL APPROVAL REQUEST*\n\n📱 *Device:* ${model}\n🔑 *HWID:* \`${cleanHwid}\`\n\n⚙️ _Select an action below to update Firebase:_`;
        const keyboard = {
            inline_keyboard: [
                [{ text: "✅ 7 Days", callback_data: `app_${cleanHwid}_7` }, { text: "✅ 16 Days", callback_data: `app_${cleanHwid}_16` }],
                [{ text: "✅ 30 Days", callback_data: `app_${cleanHwid}_30` }, { text: "✅ Lifetime", callback_data: `app_${cleanHwid}_0` }],
                [{ text: "✏️ Custom Days", callback_data: `app_${cleanHwid}_custom` }],
                [{ text: "❌ Dismiss Request", callback_data: `dis_${cleanHwid}` }]
            ]
        };

        await axios.post(`https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendMessage`, {
            chat_id: TELEGRAM_CHAT_ID,
            text: message,
            parse_mode: "Markdown",
            reply_markup: keyboard
        });

        return res.json({ success: true });
    } catch (error) {
        return res.status(500).json({ error: "Failed to dispatch request" });
    }
});

// ========================================================
// 🤖 TELEGRAM WEBHOOK: HANDLE BUTTON CLICKS & REPLIES
// ========================================================
app.post('/webhook', async (req, res) => {
    res.sendStatus(200); // Instantly tell Telegram we received it
    const update = req.body;

    try {
        if (update.callback_query) {
            const callbackId = update.callback_query.id;
            const data = update.callback_query.data;
            const chatId = update.callback_query.message.chat.id;
            const messageId = update.callback_query.message.message_id;

            // Stop the loading spinner on the button
            await axios.get(`https://api.telegram.org/bot${TELEGRAM_TOKEN}/answerCallbackQuery?callback_query_id=${callbackId}`);

            const parts = data.split('_');
            const action = parts[0];
            const hwid = parts[1];

            if (action === "app") {
                const daysType = parts[2];
                if (daysType === "custom") {
                    await axios.post(`https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendMessage`, {
                        chat_id: chatId,
                        text: `✏️ *CUSTOM DAYS ENTRY*\n\nReply to this message with the exact number of days to grant access for HWID:\n\`${hwid}\``,
                        parse_mode: "Markdown",
                        reply_markup: { force_reply: true, selective: true }
                    });
                } else {
                    const days = parseInt(daysType);
                    const expiryTime = (days === 0) ? 0 : Math.floor(Date.now() / 1000) + (days * 86400);
                    
                    await updateFirebase(`Approvals/${hwid}`, { Status: "Approved", Expiry: expiryTime });
                    
                    const durationLabel = (days === 0) ? "Lifetime" : `${days} Days`;
                    await axios.post(`https://api.telegram.org/bot${TELEGRAM_TOKEN}/editMessageText`, {
                        chat_id: chatId,
                        message_id: messageId,
                        text: `✅ *APPROVED SUCCESSFULLY*\n\n🔑 *HWID:* \`${hwid}\`\n⏳ *Duration:* ${durationLabel}`,
                        parse_mode: "Markdown"
                    });
                }
            } 
            else if (action === "dis") {
                await updateFirebase(`Approvals/${hwid}`, { Status: "Dismissed" });
                await axios.post(`https://api.telegram.org/bot${TELEGRAM_TOKEN}/editMessageText`, {
                    chat_id: chatId,
                    message_id: messageId,
                    text: `❌ *REQUEST DISMISSED*\n\n🔑 *HWID:* \`${hwid}\`\n⚠️ Access denied.`,
                    parse_mode: "Markdown"
                });
            }
        } 
        else if (update.message && update.message.reply_to_message) {
            const replyText = update.message.reply_to_message.text;
            const chatId = update.message.chat.id;
            const userText = update.message.text.trim(); 

            if (replyText && replyText.includes("CUSTOM DAYS ENTRY")) {
                const match = replyText.match(/HWID:\s*([A-F0-9_]+)/i);
                if (match && match[1]) {
                    const targetHwid = match[1];
                    const customDays = parseInt(userText);
                    
                    if (!isNaN(customDays) && customDays > 0) {
                        const expiryTime = Math.floor(Date.now() / 1000) + (customDays * 86400);
                        await updateFirebase(`Approvals/${targetHwid}`, { Status: "Approved", Expiry: expiryTime });
                        await axios.post(`https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendMessage`, {
                            chat_id: chatId,
                            text: `✅ *SUCCESS*\n\nHWID \`${targetHwid}\` has been manually approved for *${customDays}* days!`,
                            parse_mode: "Markdown"
                        });
                    } else {
                        await axios.post(`https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendMessage`, {
                            chat_id: chatId,
                            text: `❌ *ERROR*\n\nInvalid number entry. Please reply with a clean number.`,
                            parse_mode: "Markdown"
                        });
                    }
                }
            }
        }
    } catch (err) {
        console.error("Error processing webhook:", err.message);
    }
});

// Start the server
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`DPMods Backend running on port ${PORT}`);
});
          
