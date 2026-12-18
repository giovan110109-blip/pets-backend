const ordinary = group => ({
  $not: [{ $and: [{ $eq: ['$kind', 'reminder'] }, group
    ? { $ne: [{ $ifNull: ['$gameId', ''] }, ''] }
    : { $eq: ['$gameNotice', true] }] }],
})
function fields(group) {
  const check = ordinary(group)
  return {
    ...(!group ? { interactionIds: { $addToSet: { $cond: [
      { $or: [{ $eq: ['$kind','football'] }, { $eq: ['$social.type','photo'] }] }, '$_id', null,
    ] } } } : {}),
    ordinaryUnreadCount: { $sum: { $cond: [check, 1, 0] } },
    latestOrdinaryUnread: { $max: { $cond: [check, { at: '$createdAt', id: '$_id' }, null] } },
  }
}
function view(row) {
  const latest = row?.latestOrdinaryUnread
  const ids = row?.interactionIds?.filter(Boolean)
  return { ...(ids?.length ? { unreadInteractionIds: ids.slice(0,240).map(String) } : {}),
    ordinaryUnreadCount: row?.ordinaryUnreadCount || 0,
    ...(latest?.id && latest.at ? { latestOrdinaryUnread: { id: String(latest.id), at: latest.at } } : {}) }
}
module.exports = { fields, view, ordinary }
