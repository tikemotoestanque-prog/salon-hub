// LINE Webhook受信 → Supabaseのnotificationsテーブルに保存
// POST /api/webhook

import { createClient } from '@supabase/supabase-js'
import crypto from 'crypto'
import { getTemplates, applyTemplate } from './_lib/templates.js'
import { DEFAULT_SALON_NAME } from '../src/config/defaults.js'

const supabase = createClient(
  process.env.VITE_SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
)

// 署名検証には「Metaが送ってきた生のバイト列」が必要。Vercelの自動JSONパース後に
// req.bodyをJSON.stringifyし直すと、キー順序やエスケープが変わってHMACが一致しないことがある
// （実際にInstagram側の署名検証だけ401になる原因だった）。そのためbodyParserを切り、
// 自前でストリームから生ボディを読み取ってから、LINE/Instagramどちらの検証にも使う。
export const config = {
  api: {
    bodyParser: false,
  },
}

async function getRawBody(req) {
  const chunks = []
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function verifySignature(body, signature) {
  const secret = process.env.LINE_CHANNEL_SECRET
  if (!secret) return true // 未設定時はスキップ（開発用）
  const hash = crypto
    .createHmac('SHA256', secret)
    .update(body)
    .digest('base64')
  return hash === signature
}

// ===== Instagram（Meta）Webhook =====
// Socialsmiler自社IGアカウントへのDM受信を通知として記録するだけの用途（返信送信機能は持たない）。
// Vercel関数12個上限のため、新規ファイルは作らずLINE用のこのファイルに同居させている。

function verifyInstagramSignature(rawBody, signatureHeader) {
  const secret = process.env.INSTAGRAM_APP_SECRET
  if (!secret) return true // 未設定時はスキップ（開発用）
  if (!signatureHeader) return false
  const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex')
  return signatureHeader === expected
}

// DM送信者のInstagramユーザー名(顧客詳細の「外部連携」欄に手入力されているもの、例: @iketakugram)と
// 突き合わせるための正規化。先頭の@・前後の空白・大文字小文字の違いを吸収する。
function normalizeInstagramHandle(value) {
  if (!value) return ''
  return String(value).trim().replace(/^@/, '').toLowerCase()
}

// Webhookのペイロードにはsender.id（IGSID、内部ID）しか入っておらずユーザー名が含まれないため、
// Instagram Graph API（graph.instagram.com）に問い合わせてユーザー名を解決する。
// INSTAGRAM_ACCESS_TOKEN未設定の場合は解決できないため、その場合は照合をスキップする（従来通りIDだけの表示に戻る）。
async function fetchInstagramUsername(senderId) {
  const token = process.env.INSTAGRAM_ACCESS_TOKEN
  if (!token || !senderId) return null
  try {
    const res = await fetch(
      `https://graph.instagram.com/${senderId}?fields=username&access_token=${token}`
    )
    const data = await res.json()
    if (data?.username) return data.username
    console.error('[ig-webhook] username fetch failed', data)
    return null
  } catch (e) {
    console.error('[ig-webhook] username fetch error', e)
    return null
  }
}

// 解決できたユーザー名を、顧客テーブルのintegrations.instagramと突き合わせて顧客を特定する。
// 顧客数はそれほど多くない想定のため、instagram登録済みの顧客だけをまとめて取得しJS側で正規化比較する。
async function findCustomerByInstagramUsername(username) {
  const target = normalizeInstagramHandle(username)
  if (!target) return null
  const { data, error } = await supabase
    .from('customers')
    .select('id, name, integrations')
    .not('integrations->>instagram', 'is', null)
  if (error) {
    console.error('[ig-webhook] customer lookup failed', error)
    return null
  }
  const match = (data || []).find(
    (c) => normalizeInstagramHandle(c.integrations?.instagram) === target
  )
  return match || null
}

// GET /api/webhook?hub.mode=subscribe&hub.verify_token=...&hub.challenge=...
// Meta側でWebhook購読を登録する際の検証ハンドシェイク
function handleInstagramVerify(req, res) {
  const mode = req.query['hub.mode']
  const token = req.query['hub.verify_token']
  const challenge = req.query['hub.challenge']
  if (mode === 'subscribe' && token && token === process.env.INSTAGRAM_VERIFY_TOKEN) {
    return res.status(200).send(challenge)
  }
  return res.status(403).end()
}

// POST（object: 'instagram'のペイロード）→ DM受信をnotificationsに記録
async function handleInstagramEvent(req, res, rawBody, body) {
  const sig = req.headers['x-hub-signature-256']
  const sigOk = verifyInstagramSignature(rawBody, sig)
  console.log('[ig-webhook] signature check', { hasSecret: !!process.env.INSTAGRAM_APP_SECRET, hasSigHeader: !!sig, sigOk })
  if (!sigOk) {
    return res.status(401).json({ error: 'Invalid signature' })
  }

  const entries = body?.entry || []
  console.log('[ig-webhook] entries received', JSON.stringify(body).slice(0, 2000))
  for (const entry of entries) {
    const messagingEvents = entry.messaging || []
    for (const ev of messagingEvents) {
      // Instagram側からのエコー（自分が送った側）は通知しない
      if (ev.message?.is_echo) continue
      const text = ev.message?.text
      if (!text) continue
      const senderId = ev.sender?.id || null
      const timestamp = ev.timestamp ? new Date(ev.timestamp).toISOString() : new Date().toISOString()

      // 送信者のユーザー名を解決し、顧客詳細の「外部連携」欄に登録済みのInstagramアカウントと照合する。
      // 解決・照合に失敗しても通知自体は今まで通りID表示で記録する（フォールバック）。
      let customerId = null
      let customerName = senderId ? `IGユーザー(${senderId.slice(-6)})` : null
      if (senderId) {
        const username = await fetchInstagramUsername(senderId)
        if (username) {
          const match = await findCustomerByInstagramUsername(username)
          if (match) {
            customerId = match.id
            customerName = match.name
            // 一致した顧客に、送信者の生ID（IGSID）を永続化しておく。
            // ユーザー名は変わりうるが、このIDを保存しておけばトーク画面からの返信時に確実に本人へ送れる。
            if (match.integrations?.instagramId !== senderId) {
              const { error: updErr } = await supabase
                .from('customers')
                .update({ integrations: { ...(match.integrations || {}), instagramId: senderId } })
                .eq('id', match.id)
              if (updErr) console.error('[ig-webhook] customer instagramId update failed', updErr)
            }
          }
        }
      }

      const { error } = await supabase.from('notifications').insert({
        type: 'instagram_dm',
        message: text,
        customer_id: customerId,
        customer_name: customerName,
        ig_user_id: senderId,
        read: false,
        created_at: timestamp,
      })
      if (error) console.error('[ig-webhook] notifications insert failed', error)
      else console.log('[ig-webhook] notification inserted ok')

      // トーク画面の会話履歴用にも保存（LINEと同じmessagesテーブル。channelで区別）。
      // 未マッチ（customer_id無し）でも、後から紐付いた際に履歴として拾えるよう記録しておく。
      await supabase.from('messages').insert({
        customer_id: customerId,
        ig_user_id: senderId,
        channel: 'instagram',
        direction: 'in',
        text,
        read: false,
        created_at: timestamp,
      }).then(({ error: msgErr }) => msgErr && console.error('[ig-webhook] message insert failed', msgErr))
    }
  }

  return res.status(200).json({ ok: true })
}

export default async function handler(req, res) {
  if (req.method === 'GET') return handleInstagramVerify(req, res)
  if (req.method !== 'POST') return res.status(405).end()

  const rawBody = await getRawBody(req)
  let body = {}
  try {
    body = rawBody ? JSON.parse(rawBody) : {}
  } catch (e) {
    console.error('[webhook] JSON parse failed', e)
    return res.status(400).json({ error: 'Invalid JSON' })
  }

  console.log('[webhook] POST received', { hasObject: !!body?.object, object: body?.object })

  // MetaからのInstagram Webhookイベント（{object: 'instagram', entry: [...]}）は
  // LINEのペイロード（{events: [...]}）と形が違うので、ここで振り分ける
  if (body?.object) {
    return handleInstagramEvent(req, res, rawBody, body)
  }

  // 署名検証
  const sig = req.headers['x-line-signature']
  if (!verifySignature(rawBody, sig)) {
    return res.status(401).json({ error: 'Invalid signature' })
  }

  const events = body?.events || []

  for (const event of events) {
    // 友達追加イベント → 即時あいさつメッセージ
    if (event.type === 'follow') {
      const token = process.env.LINE_CHANNEL_ACCESS_TOKEN
      if (token) {
        const { data: setRow } = await supabase
          .from('settings').select('data').eq('id', 1).maybeSingle()
        const settings = (setRow && setRow.data) || {}
        const salonName = settings.salonName || DEFAULT_SALON_NAME
        const text = applyTemplate(getTemplates(settings).greeting, { salonName })
        await fetch('https://api.line.me/v2/bot/message/push', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({
            to: event.source.userId,
            messages: [{ type: 'text', text }],
          }),
        }).catch(() => {})
      }
      continue
    }

    // ブロックイベント → 通知として記録
    if (event.type === 'unfollow') {
      const lineUserId = event.source?.userId
      let customerId = null
      let customerName = null
      if (lineUserId) {
        const { data } = await supabase
          .from('customers')
          .select('id, name')
          .eq('integrations->>lineUserId', lineUserId)
          .maybeSingle()
        if (data) { customerId = data.id; customerName = data.name }
      }
      await supabase.from('notifications').insert({
        type: 'line_block',
        line_user_id: lineUserId,
        customer_id: customerId,
        customer_name: customerName,
        message: 'LINEをブロックしました',
        read: false,
        created_at: new Date(event.timestamp).toISOString(),
      })
      continue
    }

    // テキストメッセージのみ保存
    if (event.type !== 'message' || event.message?.type !== 'text') continue

    const lineUserId = event.source?.userId
    const text = event.message.text
    const timestamp = new Date(event.timestamp).toISOString()

    // LINE IDから顧客を検索
    let customerId = null
    let customerName = null
    if (lineUserId) {
      const { data } = await supabase
        .from('customers')
        .select('id, name')
        .eq('integrations->>lineUserId', lineUserId)
        .maybeSingle()
      if (data) {
        customerId = data.id
        customerName = data.name
      }
    }

    await supabase.from('notifications').insert({
      type: 'line_message',
      line_user_id: lineUserId,
      customer_id: customerId,
      customer_name: customerName,
      message: text,
      read: false,
      created_at: timestamp,
    })

    // トーク画面用：会話履歴として保存（テーブル未作成でも通知側は壊れないよう失敗許容）
    await supabase.from('messages').insert({
      customer_id: customerId,
      line_user_id: lineUserId,
      direction: 'in',
      text,
      read: false,
      created_at: timestamp,
    }).then(({ error }) => error && console.error('message insert', error))

    // キーワード自動返信：設定済みのキーワードを含んでいたら即返信（設定 > キーワード自動返信）
    const token = process.env.LINE_CHANNEL_ACCESS_TOKEN
    if (token && event.replyToken) {
      const { data: setRow } = await supabase.from('settings').select('data').eq('id', 1).maybeSingle()
      const settings = (setRow && setRow.data) || {}
      const rules = Array.isArray(settings.keywordReplies) ? settings.keywordReplies : []
      const matched = rules.find((r) => r.keyword && text.includes(r.keyword))
      if (matched && matched.reply) {
        await fetch('https://api.line.me/v2/bot/message/reply', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ replyToken: event.replyToken, messages: [{ type: 'text', text: matched.reply }] }),
        }).catch(() => {})

        // 自動返信した内容もトークの会話履歴に残す（顧客が見ても不自然にならないように）
        await supabase.from('messages').insert({
          customer_id: customerId,
          line_user_id: lineUserId,
          direction: 'out',
          text: matched.reply,
          sender: '自動返信',
          read: true,
          created_at: new Date().toISOString(),
        }).then(({ error }) => error && console.error('auto-reply message insert', error))
      }
    }
  }

  res.status(200).json({ ok: true })
}
