// 简单请求日志中间件：记录方法、路径、耗时
module.exports = async (ctx, next) => {
    const start = Date.now();
    await next();
    const cost = Date.now() - start;

    const path = ctx.path.replace(/^(\/api\/admin\/pet-game-plugins\/[^/]+\/[^/]+\/preview\/)[a-f0-9]{48}(?=\/|$)/, '$1[preview]');
    console.log(`[REQ] ${ctx.method} ${path} - ${ctx.status || 0} - ${cost}ms`);
};
