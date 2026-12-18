const ordinary = group => ({
  $not: [{ $and: [{ $eq: ['$kind', 'reminder'] }, group
    ? { $ne: [{ $ifNull: ['$gameId', ''] }, ''] }
    : { $eq: ['$gameNotice', true] }] }],
})
function fields(group) {
  const check = ordinary(group)
  return {
    ordinaryUnreadCount: { $sum: { $cond: [check, 1, 0] } },
    latestOrdinaryUnread: { $max: { $cond: [check, { at: '$createdAt', id: '$_id' }, null] } },
  }
}
function view(row) {
  const latest = row?.latestOrdinaryUnread
  return { ordinaryUnreadCount: row?.ordinaryUnreadCount || 0,
    ...(latest?.id && latest.at ? { latestOrdinaryUnread: { id: String(latest.id), at: latest.at } } : {}) }
}
module.exports = { fields, view }
