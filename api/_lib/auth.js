// 管理画面から呼ばれるAPIの「誰が呼んでいるか」を判定する共通処理。
//
// ⚠️ なぜ必要か（2026-07-25のセキュリティ監査で追加）
// api/配下のサーバー関数は service_role キー（api/_lib/admin.js）でDBに触るため、
// Supabaseの RLS（supabase/lockdown.sql）を設計上バイパスする。
// つまり「RLS施錠したから安全」ではなく、関数ごとに呼び出し元の確認が要る。
// 実際、この処理を入れるまで GET /api/notifications と POST /api/send-line は
// 無認証で、店のURLさえ知っていれば誰でも顧客名・LINE本文を読めた／
// 店のLINE公式アカウントから任意のメッセージを送れる状態だった。
//
// 使い方：
//   const user = await requireAnyUser(req)
//   if (!user) return res.status(401).json({ error: 'unauthorized' })
//
// 関連：api/notifications.js・api/send-line.js（呼び出し側）
//       src/AuthContext.jsx（フロント側のセッション。access_tokenをBearerで送る）
import { admin } from './admin.js'

// Authorization: Bearer <token> からSupabaseのアクセストークンを取り出す
function bearer(req) {
  return (req.headers.authorization || '').replace(/^Bearer\s+/i, '')
}

// ログイン中の本人確認のみ（オーナー／スタッフどちらでも可）。
// 施術記録・チェックイン・トーク返信などスタッフも行う操作に使う。
export async function requireAnyUser(req) {
  const token = bearer(req)
  if (!token) return null
  const { data, error } = await admin.auth.getUser(token)
  if (error || !data?.user) return null
  return data.user
}

// オーナー権限（user_metadata.role !== 'staff'）であることまで確認する。
// role未設定は従来どおりオーナー扱い（既存アカウントを締め出さないための後方互換。
// src/AuthContext.jsx の判定と揃えている）。
export async function requireOwner(req) {
  const user = await requireAnyUser(req)
  if (!user) return null
  const role = user.user_metadata?.role === 'staff' ? 'staff' : 'owner'
  if (role !== 'owner') return null
  return user
}
