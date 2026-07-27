import { useMemo, useEffect, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { useStore } from '../store.jsx'
import { useAuth } from '../AuthContext.jsx'
import { StatusBadge } from '../components/Badges.jsx'
import { RES_SOURCE_META } from '../data/sampleData.js'
import { useToast } from '../components/Toast.jsx'
import { yen, visitPrice, daysSince, TODAY, TODAY_ISO, IS_DEMO, resProgress } from '../utils.js'

const WD = ['日', '月', '火', '水', '木', '金', '土']

// 通知の受信ボックスを流入経路ごとに分ける（予約／LINE／Instagram）。
// LIFF経由の新規登録（new_customer）はLINE起点なのでLINE側に含める。
const notiChannel = (n) =>
  n.type === 'instagram_dm' ? 'instagram'
    : (n.type === 'reservation' || n.type === 'checkin') ? 'reservation'
      : 'line'

// 通知の受信時刻の表示。DBにはUTCのISO文字列で入っているため、そのまま切り出すと
// 日本時間から9時間ずれる（14:20に届いた通知が「05:20」と出てしまう）。
// 端末のタイムゾーンに変換したうえで、当日は時刻だけ・前日以前は日付も出す。
function fmtNotiTime(iso) {
  if (!iso) return ''
  const d = new Date(iso)
  if (isNaN(d)) return String(iso).slice(0, 16).replace('T', ' ')
  const hm = d.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })
  const isToday = d.toLocaleDateString('ja-JP') === new Date().toLocaleDateString('ja-JP')
  if (isToday) return hm
  return `${d.toLocaleDateString('ja-JP', { month: 'numeric', day: 'numeric' })} ${hm}`
}

const NOTI_TABS = [
  { key: 'all', label: 'すべて', icon: '', color: 'var(--accent)' },
  { key: 'reservation', label: '予約', icon: '📅', color: '#2c5e3c' },
  { key: 'line', label: 'LINE', icon: '💬', color: '#06C755' },
  { key: 'instagram', label: 'Instagram', icon: '📷', color: '#c13584' },
]

export default function Dashboard() {
  const { customers, reservations, settings } = useStore()
  const { session } = useAuth()
  const nav = useNavigate()
  const toast = useToast()
  const [notifications, setNotifications] = useState([])
  const [showNotifications, setShowNotifications] = useState(false)
  const [showUnrecorded, setShowUnrecorded] = useState(false)
  const [notiTab, setNotiTab] = useState('all')

  // 通知APIは顧客名・LINE本文を含むためログイン必須（api/_lib/auth.js参照）。
  // アクセストークンをBearerで送る。未ログイン時は呼ばない。
  const token = session?.access_token

  const fetchNotifications = () => {
    if (!token) return
    fetch('/api/notifications', { headers: { Authorization: `Bearer ${token}` } })
      .then((r) => r.json())
      .then((d) => setNotifications(d.notifications || []))
      .catch(() => {})
  }

  useEffect(() => {
    fetchNotifications()
    const timer = setInterval(fetchNotifications, 30000)
    return () => clearInterval(timer)
  }, [token])

  const markRead = async (id) => {
    try {
      const res = await fetch('/api/notifications', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token || ''}` },
        body: JSON.stringify({ id }),
      })
      if (!res.ok) throw new Error('failed')
      setNotifications((prev) => prev.map((n) => n.id === id ? { ...n, read: true } : n))
    } catch (e) {
      toast('既読にできませんでした。もう一度お試しください', 'error')
    }
  }

  const unreadCount = notifications.filter((n) => !n.read).length

  // タブごとの件数（バッジは未読数、タブ自体は通知が1件でもあれば出す）
  const notiTabStats = useMemo(() => {
    const s = { all: { total: notifications.length, unread: unreadCount } }
    NOTI_TABS.slice(1).forEach((t) => { s[t.key] = { total: 0, unread: 0 } })
    notifications.forEach((n) => {
      const ch = notiChannel(n)
      if (!s[ch]) return
      s[ch].total++
      if (!n.read) s[ch].unread++
    })
    return s
  }, [notifications, unreadCount])

  const visibleNotis = notiTab === 'all' ? notifications : notifications.filter((n) => notiChannel(n) === notiTab)

  const m = useMemo(() => {
    const monthPrefix = TODAY_ISO.slice(0, 7)
    let monthSales = 0, monthVisits = 0, todaySales = 0, todayVisits = 0
    customers.forEach((c) => (c.history || []).forEach((h) => {
      const p = visitPrice(h)
      if (h.date === TODAY_ISO) { todaySales += p; todayVisits++ }
      if (h.date.startsWith(monthPrefix)) { monthSales += p; monthVisits++ }
    }))
    const total = customers.length
    const repeat = total ? Math.round((customers.filter((c) => (c.visitCount || 0) >= 2).length / total) * 100) : 0
    const followupDays = settings.thresholds.followupDays
    const followup = customers.filter((c) => { const d = daysSince(c.lastVisit); return d != null && d >= followupDays }).length

    // ステータス内訳
    const statusCounts = {}
    Object.keys(settings.statuses).forEach((k) => { statusCounts[k] = 0 })
    customers.forEach((c) => { statusCounts[c.status] = (statusCounts[c.status] || 0) + 1 })

    // 予約経路の内訳（全予約）
    const srcCounts = {}
    Object.keys(RES_SOURCE_META).forEach((k) => { srcCounts[k] = 0 })
    reservations.forEach((r) => { srcCounts[r.source] = (srcCounts[r.source] || 0) + 1 })
    const resTotal = reservations.length || 1
    const lineRate = Math.round(((srcCounts.line || 0) / resTotal) * 100)

    // LINE未活用の優良客（誘導対象）：LINE未連携で来店回数が多い順
    const lineTargets = customers
      .filter((c) => c.integrations?.line !== '連携済')
      .sort((a, b) => (b.visitCount || 0) - (a.visitCount || 0))
      .slice(0, 6)

    // 今日の予約一覧（キャンセル除く・時間順）
    const todayResList = reservations
      .filter((r) => r.date === TODAY_ISO && !r.cancelled)
      .sort((a, b) => a.start.localeCompare(b.start))
    const todayRes = todayResList.length

    // 施術記録が未入力の予約：時刻が過ぎていて（今日なら来店時刻を過ぎている）、
    // キャンセルではなく、顧客に紐付いていて、その日の施術記録がまだ無いもの。
    // 施術記録とのひも付けは日付一致で見る（addTreatmentの「1日1来店」判定と同じ考え方）
    const now = new Date()
    const unrecorded = reservations
      .filter((r) => !r.cancelled && r.customerId && r.date <= TODAY_ISO)
      .filter((r) => r.date < TODAY_ISO || resProgress(r, now) === 'done')
      .map((r) => ({ r, c: customers.find((x) => x.id === r.customerId) }))
      .filter(({ r, c }) => c && !(c.history || []).some((h) => h.date === r.date))
      .sort((a, b) => (a.r.date < b.r.date ? 1 : a.r.date > b.r.date ? -1 : b.r.start.localeCompare(a.r.start)))

    // 今月誕生日のお客様
    const thisMonth = String(TODAY.getMonth() + 1).padStart(2, '0')
    const birthdayCustomers = customers
      .filter((c) => c.birthday && c.birthday.slice(5, 7) === thisMonth)
      .sort((a, b) => (a.birthday || '').slice(8).localeCompare((b.birthday || '').slice(8)))

    return { monthSales, monthVisits, todaySales, todayVisits, repeat, followup, statusCounts, srcCounts, resTotal, lineRate, lineTargets, todayRes, todayResList, birthdayCustomers, unrecorded }
  }, [customers, reservations, settings])

  const today = new Date(TODAY_ISO + 'T00:00:00')
  const maxStatus = Math.max(1, ...Object.values(m.statusCounts))

  return (
    <div>
      <div className="page-head">
        <div>
          <h1>ダッシュボード</h1>
          <p>{TODAY_ISO}（{WD[today.getDay()]}）時点 / お店の今の数字をひと目で</p>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button className="btn ghost" onClick={() => nav('/lp')}>デモHPを見る</button>
          {settings.instagramUrl && (
            <a
              className="btn ghost"
              href={settings.instagramUrl}
              target="_blank"
              rel="noopener noreferrer"
              style={{ display: 'inline-flex', alignItems: 'center', textDecoration: 'none' }}
            >📷 Instagramを開く</a>
          )}
        </div>
      </div>

      <div className="kpi-row">
        <div className="card kpi">
          <div className="kpi-label">今月の売上（推定）</div>
          <div className="kpi-val">{yen(m.monthSales)}</div>
          <div className="kpi-sub">今日 {yen(m.todaySales)}</div>
        </div>
        <div className="card kpi">
          <div className="kpi-label">今月の来店数</div>
          <div className="kpi-val">{m.monthVisits}<span className="u">人</span></div>
          <div className="kpi-sub">今日 {m.todayVisits}人</div>
        </div>
        <div className="card kpi">
          <div className="kpi-label">リピート率</div>
          <div className="kpi-val">{m.repeat}<span className="u">%</span></div>
          <div className="kpi-sub">2回以上来店の割合</div>
        </div>
        <div className="card kpi alert" onClick={() => nav('/alerts')} style={{ cursor: 'pointer' }}>
          <div className="kpi-label">フォロー漏れ</div>
          <div className="kpi-val">{m.followup}<span className="u">人</span></div>
          <div className="kpi-sub">{settings.thresholds.followupDays}日以上未来店 →</div>
        </div>
      </div>

      <div className="dash-grid">
        {/* LEFT */}
        <div>
          {/* LINE連携の問題アラート（トークン失効・利用制限＝いわゆるBAN検知） */}
          {settings.lineHealth && settings.lineHealth.ok === false && (
            <div className="card section" style={{ background: '#fdeaea', border: '1px solid #ef9a9a' }}>
              <h3>⚠️ LINE連携に問題が発生している可能性があります</h3>
              <p style={{ margin: '0 0 6px', fontSize: 13, color: '#b71c1c' }}>{settings.lineHealth.lastError || '原因不明のエラー'}</p>
              <p style={{ margin: '0 0 10px', fontSize: 12, color: 'var(--muted)' }}>
                最終確認：{settings.lineHealth.lastCheckedAt ? new Date(settings.lineHealth.lastCheckedAt).toLocaleString('ja-JP') : '-'}
                （連続{settings.lineHealth.consecutiveFailures || 0}回失敗）。
                LINE Official Account Managerでチャンネルの状態をご確認ください。
              </p>
              <Link className="link-btn" to="/settings">設定画面で確認する →</Link>
            </div>
          )}

          {/* 通知欄（最優先）：最初の6件は常に表示、それ以降は「詳しく見る」で開閉 */}
          <div className="card section">
            <h3>
              <span>お客様からの通知</span>
              {unreadCount > 0 && <span className="notice-count">{unreadCount}件未読</span>}
            </h3>
            <p style={{ margin: '0 0 10px', fontSize: 12, color: 'var(--muted)' }}>予約・LINEメッセージ・InstagramのDMなど、対応が必要な通知がここに届きます。（30秒ごと自動更新）</p>
            {notifications.length === 0 ? (
              <div style={{ color: 'var(--muted)', fontSize: 13 }}>新しい通知はありません</div>
            ) : (
              <>
              {/* 受信ボックスのタブ：流入経路ごとに絞り込む */}
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', margin: '0 0 10px' }}>
                {NOTI_TABS.map((t) => {
                  const st = notiTabStats[t.key] || { total: 0, unread: 0 }
                  const active = notiTab === t.key
                  return (
                    <button
                      key={t.key}
                      onClick={() => { setNotiTab(t.key); setShowNotifications(false) }}
                      style={{
                        display: 'flex', alignItems: 'center', gap: 4,
                        fontSize: 12, padding: '4px 10px', borderRadius: 999, cursor: 'pointer',
                        border: `1px solid ${active ? t.color : '#ddd'}`,
                        background: active ? t.color : '#fff',
                        color: active ? '#fff' : st.total ? '#555' : '#aaa',
                        fontWeight: active ? 700 : 400,
                      }}
                    >
                      {t.icon && <span>{t.icon}</span>}
                      <span>{t.label}</span>
                      <span style={{ opacity: 0.8 }}>{st.total}</span>
                      {st.unread > 0 && (
                        <span style={{
                          fontSize: 10, lineHeight: 1, padding: '2px 5px', borderRadius: 999,
                          background: active ? 'rgba(255,255,255,.28)' : '#e53935',
                          color: '#fff', fontWeight: 700,
                        }}>{st.unread}</span>
                      )}
                    </button>
                  )
                })}
              </div>
              {visibleNotis.length === 0 ? (
              <div style={{ color: 'var(--muted)', fontSize: 13 }}>このカテゴリの通知はありません</div>
              ) : (
              <>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {(showNotifications ? visibleNotis.slice(0, 15) : visibleNotis.slice(0, 6)).map((n) => {
                  const isBlock = n.type === 'line_block'
                  const isReservation = n.type === 'reservation'
                  const isCheckin = n.type === 'checkin'
                  const isNewCustomer = n.type === 'new_customer'
                  const isInstagramDm = n.type === 'instagram_dm'
                  const bgColor = n.read ? 'var(--bg)' : isBlock ? '#fff3f3' : isReservation ? '#f0faf4' : isCheckin ? '#fef6ec' : isNewCustomer ? '#f3f0fb' : isInstagramDm ? '#fbe6f1' : '#f0f9ff'
                  const borderColor = n.read ? '#eee' : isBlock ? '#ef9a9a' : isReservation ? '#a5d6a7' : isCheckin ? '#f0c987' : isNewCustomer ? '#c3b2e8' : isInstagramDm ? '#e6a9c9' : '#90caf9'
                  const icon = isBlock ? '🚫' : isReservation ? '📅' : isCheckin ? '✅' : isNewCustomer ? '🆕' : isInstagramDm ? '📷' : '💬'
                  const iconColor = isBlock ? '#d32f2f' : isReservation ? '#2c5e3c' : isCheckin ? '#c77f1a' : isNewCustomer ? '#6a3fb5' : isInstagramDm ? '#c13584' : '#06C755'
                  return (
                    <div key={n.id} style={{ padding: '8px 10px', borderRadius: 8, background: bgColor, border: `1px solid ${borderColor}`, display: 'flex', flexDirection: 'column', gap: 4 }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <span style={{ fontWeight: n.read ? 400 : 700, fontSize: 13 }}>
                          <span style={{ color: iconColor, marginRight: 4 }}>{icon}</span>
                          {n.customer_id ? (
                            <span style={{ cursor: 'pointer', color: 'var(--accent)' }} onClick={() => nav('/customer/' + n.customer_id)}>{n.customer_name}</span>
                          ) : (n.customer_name || '未登録のお客様')}
                        </span>
                        <span style={{ fontSize: 11, color: 'var(--muted)' }}>{fmtNotiTime(n.created_at)}</span>
                      </div>
                      <div style={{ fontSize: 13, color: isBlock ? '#d32f2f' : '#333' }}>{n.message}</div>
                      <div style={{ display: 'flex', gap: 8, marginTop: 2 }}>
                        {!n.read && (
                          <button onClick={() => markRead(n.id)} style={{ fontSize: 11, padding: '2px 8px', border: '1px solid #aaa', borderRadius: 4, background: 'none', cursor: 'pointer', color: '#555' }}>既読にする</button>
                        )}
                        {!isBlock && !isReservation && !isCheckin && !isNewCustomer && !isInstagramDm && (
                          n.customer_id
                            ? <button onClick={() => nav('/talk/' + n.customer_id)} style={{ fontSize: 11, padding: '2px 8px', border: '1px solid #06C755', borderRadius: 4, background: 'none', cursor: 'pointer', color: '#06C755' }}>トークで返信 →</button>
                            : <a href="https://chat.line.biz/account/@280vvwct" target="_blank" rel="noreferrer" style={{ fontSize: 11, padding: '2px 8px', border: '1px solid #06C755', borderRadius: 4, background: 'none', cursor: 'pointer', color: '#06C755', textDecoration: 'none' }}>LINEで返信 →</a>
                        )}
                        {isReservation && <a href="/timetable" style={{ fontSize: 11, padding: '2px 8px', border: '1px solid #2c5e3c', borderRadius: 4, background: 'none', cursor: 'pointer', color: '#2c5e3c', textDecoration: 'none' }}>予約表を見る →</a>}
                        {(isCheckin || isNewCustomer) && n.customer_id && <button onClick={() => nav('/customer/' + n.customer_id)} style={{ fontSize: 11, padding: '2px 8px', border: `1px solid ${iconColor}`, borderRadius: 4, background: 'none', cursor: 'pointer', color: iconColor }}>カルテを見る →</button>}
                        {isInstagramDm && (
                          n.customer_id
                            ? <button onClick={() => nav('/talk/' + n.customer_id)} style={{ fontSize: 11, padding: '2px 8px', border: `1px solid ${iconColor}`, borderRadius: 4, background: 'none', cursor: 'pointer', color: iconColor }}>トークで返信 →</button>
                            : <a href="https://www.instagram.com/direct/inbox/" target="_blank" rel="noreferrer" style={{ fontSize: 11, padding: '2px 8px', border: `1px solid ${iconColor}`, borderRadius: 4, background: 'none', cursor: 'pointer', color: iconColor, textDecoration: 'none' }}>Instagramで返信 →</a>
                        )}
                      </div>
                    </div>
                  )
                })}
              </div>
              {visibleNotis.length > 6 && (
                <p
                  style={{ margin: '8px 0 0', fontSize: 12, color: 'var(--accent)', cursor: 'pointer' }}
                  onClick={() => setShowNotifications((v) => !v)}
                >
                  {showNotifications ? '閉じる ▲' : `他 ${Math.min(visibleNotis.length, 15) - 6} 件を詳しく見る ▼`}
                </p>
              )}
              </>
              )}
              </>
            )}
          </div>

          {/* 施術記録もれアラート：最初の6件は常に表示、それ以降は「詳しく見る」で開閉 */}
          {m.unrecorded.length > 0 && (
            <div className="card section" style={{ background: '#fff8f0', border: '1px solid #f0c987' }}>
              <h3>⚠️ 施術記録の入力もれ（{m.unrecorded.length}件）</h3>
              <p style={{ margin: '0 0 10px', fontSize: 12, color: 'var(--muted)' }}>来店時刻を過ぎているのに、まだ施術記録が入力されていない予約です。売上台帳にも反映されません。</p>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {(showUnrecorded ? m.unrecorded.slice(0, 30) : m.unrecorded.slice(0, 6)).map(({ r, c }) => (
                  <div key={r.id} className="target-row" onClick={() => nav(`/record/${c.id}?date=${encodeURIComponent(r.date)}&staff=${encodeURIComponent(r.staff || '')}&menu=${encodeURIComponent(r.menu || '')}`)}>
                    <div>
                      <div className="tname">{c.name}</div>
                      <div className="tsub">{r.date}（{r.start}〜） / {r.menu || 'メニュー未記入'} / 担当 {r.staff || '未定'}</div>
                    </div>
                    <span className="tcta">記録する →</span>
                  </div>
                ))}
              </div>
              {m.unrecorded.length > 6 && (
                <p
                  style={{ margin: '8px 0 0', fontSize: 12, color: 'var(--accent)', cursor: 'pointer' }}
                  onClick={() => setShowUnrecorded((v) => !v)}
                >
                  {showUnrecorded ? '閉じる ▲' : `他 ${Math.min(m.unrecorded.length, 30) - 6} 件を詳しく見る ▼`}
                </p>
              )}
              {showUnrecorded && m.unrecorded.length > 30 && (
                <p style={{ margin: '8px 0 0', fontSize: 12, color: 'var(--muted)' }}>他 {m.unrecorded.length - 30} 件あります。予約タイムテーブルの「記録未」バッジからも確認できます。</p>
              )}
            </div>
          )}

          {m.birthdayCustomers.length > 0 && (
            <div className="card section">
              <h3>今月お誕生日のお客様（{m.birthdayCustomers.length}名）</h3>
              <p style={{ margin: '0 0 10px', fontSize: 12, color: 'var(--muted)' }}>バースデークーポンやメッセージを送るチャンスです！</p>
              {m.birthdayCustomers.map((c) => (
                <div key={c.id} className="target-row" onClick={() => nav('/customer/' + c.id)}>
                  <div>
                    <div className="tname">{c.name}</div>
                    <div className="tsub">{c.birthday?.slice(5).replace('-', '/')} 生まれ / 来店 {c.visitCount}回</div>
                  </div>
                  <span className="tcta">カルテ →</span>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* RIGHT */}
        <div>
          <div className="card section">
            <h3>本日の予約（{m.todayRes}件）</h3>
            {m.todayResList.length === 0 ? (
              <div style={{ color: 'var(--muted)', fontSize: 13 }}>本日の予約はありません</div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {m.todayResList.map((r) => {
                  const prog = IS_DEMO ? resProgress(r) : null
                  // 前回カルテのプレビュー（写真・メモを一目で）：忙しい時にすぐ思い出せるように
                  const c = r.customerId ? customers.find((x) => x.id === r.customerId) : null
                  const prevRecord = c?.history?.find((h) => h.date !== r.date) || null
                  const prevPhoto = prevRecord?.photos?.[0]?.url
                  // メモが未入力の記録も多いため、メモが無いときは前回来店日＋メニューを代わりに出す
                  const prevSummary = prevRecord
                    ? (prevRecord.note
                        ? prevRecord.note
                        : [prevRecord.date ? prevRecord.date.slice(5).replace('-', '/') : '', prevRecord.menu].filter(Boolean).join(' '))
                    : ''
                  return (
                  <div key={r.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '6px 8px', background: 'var(--bg)', borderRadius: 6, cursor: 'pointer' }} onClick={() => nav(r.customerId ? '/customer/' + r.customerId : '/timetable')}>
                    <span style={{ fontWeight: 700, fontSize: 13, minWidth: 48 }}>{r.start}</span>
                    {prevPhoto && (
                      <img src={prevPhoto} alt="" style={{ width: 28, height: 28, borderRadius: 6, objectFit: 'cover', flexShrink: 0 }} />
                    )}
                    <span style={{ flex: 1, fontSize: 13, minWidth: 0 }}>
                      <div>{r.customer}</div>
                      {prevSummary && (
                        <div style={{ fontSize: 11, color: 'var(--muted)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                          前回カルテ：{prevSummary}
                        </div>
                      )}
                    </span>
                    <span style={{ fontSize: 12, color: 'var(--muted)' }}>{r.menu}</span>
                    <span style={{ fontSize: 12, color: 'var(--muted)' }}>{r.staff}</span>
                    {prog && <span className={'res-chip res-chip-' + prog}>{prog === 'done' ? '✓ 済' : prog === 'now' ? '来店中' : '予定'}</span>}
                  </div>
                )})}
              </div>
            )}
            <div className="mini-stats" style={{ marginTop: 12 }}>
              <div><b>{m.todayVisits}</b><span>来店済み</span></div>
              <div><b>{yen(m.todaySales)}</b><span>本日売上</span></div>
            </div>
            <Link className="link-btn" to="/timetable" style={{ marginTop: 10, display: 'inline-block' }}>予約タイムテーブルへ →</Link>
          </div>

          <div className="card section">
            <h3>顧客ステータス内訳</h3>
            {Object.entries(settings.statuses).map(([k, meta]) => (
              <div className="bar-row" key={k}>
                <span className="bar-name">{meta.icon} {meta.label}</span>
                <div className="bar-track"><div className="bar-fill" style={{ width: `${(m.statusCounts[k] / maxStatus) * 100}%`, background: meta.color }} /></div>
                <span className="bar-num">{m.statusCounts[k] || 0}</span>
              </div>
            ))}
            <Link className="link-btn" to="/customers" style={{ marginTop: 8, display: 'inline-block' }}>顧客一覧を見る →</Link>
          </div>

          <div className="card section">
            <h3>予約のLINE化率</h3>
            <div className="line-rate">
              <div className="line-rate-num">{m.lineRate}<span>%</span></div>
              <div className="line-rate-cap">全予約のうち公式LINE経由の割合<br />（電話・HPBをLINEに寄せるほどコスト減＆囲い込み）</div>
            </div>
            {Object.entries(RES_SOURCE_META).map(([k, meta]) => (
              <div className="bar-row" key={k}>
                <span className="bar-name"><i className="src-dot" style={{ background: meta.bar }} />{meta.label}</span>
                <div className="bar-track"><div className="bar-fill" style={{ width: `${((m.srcCounts[k] || 0) / m.resTotal) * 100}%`, background: meta.bar }} /></div>
                <span className="bar-num">{m.srcCounts[k] || 0}</span>
              </div>
            ))}
          </div>

          <div className="card section">
            <h3>LINE未活用の優良客（友だち追加の誘導対象）</h3>
            <p style={{ margin: '0 0 10px', fontSize: 12, color: 'var(--muted)' }}>来店回数が多いのに公式LINE未連携の人。ここを友だち追加に繋げると、次回からLINEで自動リピート化できます。</p>
            {m.lineTargets.length === 0 ? (
              <div style={{ color: 'var(--muted)', fontSize: 13 }}>該当なし（みんなLINE連携済み）🎉</div>
            ) : m.lineTargets.map((c) => (
              <div className="target-row" key={c.id} onClick={() => nav('/customer/' + c.id)}>
                <div>
                  <div className="tname">{c.name} <StatusBadge status={c.status} /></div>
                  <div className="tsub">来店 {c.visitCount}回 / 累計 {yen(c.totalSpent)} / 担当 {c.assignedStaff || '未定'}</div>
                </div>
                <span className="tcta">LINE誘導 →</span>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  )
}
