// Instagram（Meta）へメッセージを送るための共通ヘルパー。
// _lib配下なのでVercelのサーバーレス関数数にはカウントされない（api/webhook.js・api/send-line.jsから読み込んで使う）。
//
// 送信にはINSTAGRAM_ACCESS_TOKEN（instagram_business_manage_messages権限つき）が必要。
// 送れるのは「相手がこちらに直近24時間以内にDMを送ってきている」場合のみ（Meta側の仕様）。
// それを過ぎているとMeta側がエラーを返すので、そのエラーメッセージをそのまま呼び出し元へ返す。

export async function sendInstagramMessage(recipientId, text) {
  const token = process.env.INSTAGRAM_ACCESS_TOKEN
  if (!token) return { ok: false, error: 'INSTAGRAM_ACCESS_TOKENが未設定です' }
  if (!recipientId) return { ok: false, error: '送信先のInstagramユーザーIDがありません' }

  try {
    const res = await fetch(`https://graph.instagram.com/v25.0/me/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        recipient: { id: recipientId },
        message: { text },
      }),
    })
    const data = await res.json().catch(() => null)
    if (!res.ok) {
      // Meta側のエラーメッセージ（24時間ウィンドウ超過など）をそのまま呼び出し元に伝える
      const msg = data?.error?.message || `Instagram送信に失敗しました（status ${res.status}）`
      return { ok: false, error: msg, status: res.status }
    }
    return { ok: true, data }
  } catch (e) {
    return { ok: false, error: String(e) }
  }
}
