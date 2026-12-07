'use strict';
const axios = require('axios');
const { httpAgent, httpsAgent } = require('./lib/httpAgents');
const FEISHU_APP_ID = process.env.FEISHU_APP_ID || '';
const FEISHU_APP_SECRET = process.env.FEISHU_APP_SECRET || '';
const FEISHU_RECEIVE_ID_TYPE = process.env.FEISHU_RECEIVE_ID_TYPE || '';
const FEISHU_RECEIVE_ID = process.env.FEISHU_RECEIVE_ID || '';
const VALID_RECEIVE_TYPES = ['open_id', 'union_id', 'user_id', 'email', 'chat_id'];

let feishuToken = '';
let feishuTokenExpire = 0;
let feishuTokenPromise = null;

async function getFeishuToken() {
    if (!FEISHU_APP_ID || !FEISHU_APP_SECRET) return null;
    if (feishuToken && Date.now() < feishuTokenExpire) return feishuToken;
    if (feishuTokenPromise) return feishuTokenPromise;

    feishuTokenPromise = (async () => {
        try {
            const res = await axios.post(
                'https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal',
                { app_id: FEISHU_APP_ID, app_secret: FEISHU_APP_SECRET },
                { timeout: 10000, httpAgent, httpsAgent }
            );
            if (res.data.code === 0) {
                feishuToken = res.data.tenant_access_token;
                feishuTokenExpire = Date.now() + (res.data.expire * 1000) - 60000;
                return feishuToken;
            }
            console.error('获取飞书 Token 失败, 业务错误:', res.data);
        } catch (e) {
            console.error('获取飞书 Token 失败:', e.message);
        }
        return null;
    })().finally(() => {
        feishuTokenPromise = null;
    });
    return feishuTokenPromise;
}

// 飞书消息串行队列
let feishuQueue = Promise.resolve();
const FEISHU_QUEUE_MAX_DEPTH = 50;
let feishuQueueDepth = 0;

async function feishuSendImpl(title, text, isAlert) {
    if (!FEISHU_RECEIVE_ID || !FEISHU_RECEIVE_ID_TYPE || !VALID_RECEIVE_TYPES.includes(FEISHU_RECEIVE_ID_TYPE)) {
        console.log(`[飞书通知跳过] 未正确配置接收方 (type=${FEISHU_RECEIVE_ID_TYPE}): ${title}`);
        return;
    }
    const token = await getFeishuToken();
    if (!token) return;

    try {
        const msgType = isAlert ? 'post' : 'text';
        const contentStr = isAlert
            ? JSON.stringify({ zh_cn: { title: title, content: [[{ tag: 'text', text: text }]] } })
            : JSON.stringify({ text: `${title}\n${text}` });

        const resp = await axios.post(
            `https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=${FEISHU_RECEIVE_ID_TYPE}`,
            { receive_id: FEISHU_RECEIVE_ID, msg_type: msgType, content: contentStr },
            { headers: { Authorization: `Bearer ${token}` }, timeout: 10000, httpAgent, httpsAgent }
        );
        if (resp.data && resp.data.code !== 0) {
            console.error('飞书接口业务错误:', resp.data);
        }
    } catch (err) {
        console.error('飞书通知发送失败:', err.response?.data?.msg || err.message);
    }
}

function sendFeishuMsg(title, text, isAlert = false) {
    if (feishuQueueDepth >= FEISHU_QUEUE_MAX_DEPTH) {
        console.warn(`[飞书队列溢出] 已有 ${feishuQueueDepth} 条 pending, 丢弃: ${title}`);
        return;
    }
    feishuQueueDepth++;
    feishuQueue = feishuQueue
        .then(() => feishuSendImpl(title, text, isAlert))
        .catch(e => console.error('飞书队列异常:', e.message))
        .finally(() => { feishuQueueDepth--; });
}

// ================= 飞书富文本 (post) 消息发送（支持加粗高亮 + 多段多行） =================
/**
 * contentLines 格式：Array<Array<Segment>>  每个子数组代表一行。
 * Segment: { text: string, bold?: boolean, color?: string }
 * 例：
 *   [
 *     [{text:'入场:', bold:true}, {text:' 74783.35'}],
 *     [{text:'止损:', bold:true}, {text:' 75463.89'}]
 *   ]
 */
function isFeishuConfigured() {
    return Boolean(
        FEISHU_APP_ID &&
        FEISHU_APP_SECRET &&
        FEISHU_RECEIVE_ID &&
        FEISHU_RECEIVE_ID_TYPE &&
        VALID_RECEIVE_TYPES.includes(FEISHU_RECEIVE_ID_TYPE)
    );
}

async function feishuSendRichImpl(title, contentLines, retry = 2) {
    if (!FEISHU_RECEIVE_ID || !FEISHU_RECEIVE_ID_TYPE || !VALID_RECEIVE_TYPES.includes(FEISHU_RECEIVE_ID_TYPE)) {
        console.log(`[飞书通知跳过] 未正确配置接收方 (type=${FEISHU_RECEIVE_ID_TYPE}): ${title}`);
        return { ok: false, error: '未正确配置飞书接收方' };
    }
    const token = await getFeishuToken();
    if (!token) return { ok: false, error: '获取飞书 Token 失败或未配置飞书应用凭证' };

    // 转 Feishu post content 结构
    const post_content = contentLines.map(line =>
        (line.length ? line : [{ text: ' ' }]).map(seg => {
            const node = { tag: 'text', text: String(seg.text ?? '') };
            const style = [];
            if (seg.bold) style.push('bold');
            if (seg.italic) style.push('italic');
            if (style.length) node.style = style;
            return node;
        })
    );

    const contentStr = JSON.stringify({ zh_cn: { title, content: post_content } });
    let lastErr = null;
    for (let attempt = 0; attempt <= retry; attempt++) {
        try {
            const resp = await axios.post(
                `https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=${FEISHU_RECEIVE_ID_TYPE}`,
                { receive_id: FEISHU_RECEIVE_ID, msg_type: 'post', content: contentStr },
                { headers: { Authorization: `Bearer ${token}` }, timeout: 10000, httpAgent, httpsAgent }
            );
            if (resp.data && resp.data.code !== 0) {
                console.error('飞书富文本业务错误:', resp.data);
                lastErr = new Error(resp.data.msg || `biz=${resp.data.code}`);
                // 99991663/99991664 token 过期类错误才重试
                if (![99991663, 99991664].includes(resp.data.code)) {
                    return { ok: false, error: lastErr.message };
                }
            } else {
                return { ok: true }; // 成功
            }
        } catch (err) {
            lastErr = err;
            console.error(`飞书富文本第 ${attempt + 1} 次发送失败:`, err.response?.data?.msg || err.message);
        }
        if (attempt < retry) await new Promise(r => setTimeout(r, 800 * (attempt + 1)));
    }
    const errMsg = lastErr?.response?.data?.msg || lastErr?.message || '飞书发送失败';
    if (lastErr) console.error('飞书富文本最终失败:', errMsg);
    return { ok: false, error: errMsg };
}

function sendFeishuRichMsg(title, contentLines) {
    if (feishuQueueDepth >= FEISHU_QUEUE_MAX_DEPTH) {
        console.warn(`[飞书队列溢出] 已有 ${feishuQueueDepth} 条 pending, 丢弃富文本: ${title}`);
        return;
    }
    feishuQueueDepth++;
    feishuQueue = feishuQueue
        .then(() => feishuSendRichImpl(title, contentLines))
        .catch(e => console.error('飞书富文本队列异常:', e.message))
        .finally(() => { feishuQueueDepth--; });
}

function sendFeishuRichMsgAsync(title, contentLines) {
    if (feishuQueueDepth >= FEISHU_QUEUE_MAX_DEPTH) {
        return Promise.resolve({ ok: false, error: '飞书发送队列已满，请稍后重试' });
    }
    feishuQueueDepth++;
    let result = { ok: false, error: '飞书发送异常' };
    const task = feishuQueue
        .then(async () => {
            result = await feishuSendRichImpl(title, contentLines);
        })
        .catch(e => {
            console.error('飞书富文本队列异常:', e.message);
            result = { ok: false, error: e.message || '飞书发送异常' };
        })
        .finally(() => {
            feishuQueueDepth--;
        });
    feishuQueue = task;
    return task.then(() => result);
}


module.exports = { sendFeishuMsg, sendFeishuRichMsg, sendFeishuRichMsgAsync, isFeishuConfigured };
