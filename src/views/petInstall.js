const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { getPublicSiteURL } = require('../config/publicUrls')
const { INSTALL_LANDING, MAC_INSTALL_LANDING, INSTALL_LINK_TTL_MS } = require('../services/petReleaseService')

const INSTALL_ASSETS = INSTALL_LANDING + '/assets'
const styles = readFileSync(join(__dirname, 'petInstall.css'), 'utf8')
const expiryNote = `链接自生成起 ${INSTALL_LINK_TTL_MS / 60000} 分钟内有效`

function renderPetInstallPage(nonce, status, mac = false) {
  const landing = mac ? MAC_INSTALL_LANDING : INSTALL_LANDING
  const os = mac ? 'macOS' : 'Windows'
  const format = mac ? '.dmg' : '.exe'
  const homepage = getPublicSiteURL().replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;')
  const failed = status >= 400
  const retry = failed && status !== 403
  const note = {
    403: '下载链接无效或已过期，请联系发送者重新生成。',
    415: '下载请求无效，请返回原下载页重试。',
  }[status] || (failed ? '安装包暂不可用，请稍后重试。' : expiryNote)

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <title>下载醒酒器桌宠 · ${os}</title>
  <link rel="icon" href="${INSTALL_ASSETS}/favicon.png" type="image/png">
  <style nonce="${nonce}">${styles}</style>
</head>
<body class="pet-install">
  <header class="pet-install__header">
    <div class="pet-install__container pet-install__nav">
      <a class="pet-install__brand" href="${homepage}">
        <picture>
          <source media="(prefers-color-scheme: dark)" srcset="${INSTALL_ASSETS}/logo-light.png">
          <img src="${INSTALL_ASSETS}/logo-dark.png" width="330" height="90" alt="醒酒器首页">
        </picture>
      </a>
      <a class="pet-install__home" href="${homepage}">醒酒器首页 <span aria-hidden="true">↗</span></a>
    </div>
  </header>
  <main class="pet-install__container pet-install__hero">
    <div>
      <h1 class="pet-install__title">醒酒器桌宠</h1>
      <p class="pet-install__intro">会互动、能提醒你的桌面伙伴。</p>
      <div class="pet-install__platform">
        <span class="${mac ? '' : 'pet-install__windows'}" aria-hidden="true"></span>
        <span>${mac ? 'macOS · Apple 芯片' : 'Windows 64 位'}</span>
        <span class="pet-install__format">${format} 安装包</span>
      </div>
      ${retry ? `<a id="retry" class="pet-install__action" href="${landing}">返回重试</a>` : `
      <form id="install-form" method="post" action="${landing}">
        <input type="hidden" name="token" id="token">
        <button class="pet-install__action" id="download" type="submit" aria-describedby="status" disabled>
          <span aria-hidden="true">↓</span> 下载 ${os} 安装包
        </button>
      </form>`}
      <p class="pet-install__status${failed ? ' pet-install__status--error' : ''}" role="status">
        <span aria-hidden="true">◷</span><span id="status">${note}</span>
      </p>
      ${failed ? '' : '<noscript>请启用 JavaScript 后重试。</noscript>'}
    </div>
    <div class="pet-install__art">
      <span class="pet-install__window" aria-hidden="true"></span>
      <span class="pet-install__spark" aria-hidden="true">✦</span>
      <img class="pet-install__tiger" src="${INSTALL_ASSETS}/xingjiuqi-cheer.png" width="192" height="208" alt="醒酒器小老虎">
    </div>
  </main>
  <footer class="pet-install__footer">
    <p class="pet-install__container"><span aria-hidden="true">ⓘ</span> ${mac ? '下载后，打开 .dmg，把桌宠拖到「应用程序」。' : '下载后，双击 .exe 文件并按提示安装。'}</p>
  </footer>
  ${failed ? `<script nonce="${nonce}">
    // 同一标签页粘贴新链接时，片段变化可能仍停留在 POST 错误页，需重新用 GET 打开。
    window.addEventListener('hashchange', () => {
      if (/^#[0-9a-f]{64}$/.test(location.hash)) location.replace('${landing}?reopen=1' + location.hash)
    })
    ${retry ? `document.getElementById('retry').addEventListener('click', (event) => {
      if (history.length <= 1) return
      event.preventDefault()
      history.back()
    })` : ''}
  </script>` : `<script nonce="${nonce}">
    const input = document.getElementById('token')
    const button = document.getElementById('download')
    const status = document.getElementById('status')

    // 链接凭证只从片段读入表单，返回下载页时重新检查当前片段。
    function updateLink() {
      const token = location.hash.slice(1)
      const valid = /^[0-9a-f]{64}$/.test(token)
      input.value = valid ? token : ''
      button.disabled = !valid
      status.parentElement.classList.toggle('pet-install__status--error', !valid)
      status.textContent = valid ? '${expiryNote}' : '下载链接不完整，请向发送者索取完整链接。'
    }

    updateLink()
    window.addEventListener('pageshow', updateLink)
    window.addEventListener('hashchange', updateLink)
    document.getElementById('install-form').addEventListener('submit', () => {
      status.textContent = '下载请求已提交，请在浏览器的下载列表中查看。'
    })
  </script>`}
</body>
</html>`
}

module.exports = { INSTALL_ASSETS, renderPetInstallPage }
