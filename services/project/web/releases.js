// Each repository paginates independently. Detaching a view also discards late responses to it.
export async function showReleases(main, { h, api, boardLink, refresh, unauthorized }) {
  const catalog = h('section', { class: 'release-catalog', 'aria-label': '发布版本' })
  const body = h('div', { class: 'release-projects' })
  const message = (s) => h('p', { class: 'release-note', text: s })
  const refreshButton = h('button', { class: 'btn', text: '刷新', onclick: refresh })
  catalog.append(h('div', { class: 'release-heading' }, h('h1', { text: '发布版本' }), refreshButton), body)
  main.replaceChildren(catalog)
  body.append(message('正在读取项目…'))
  let sources
  try {
    sources = (await api('GET', '/v1/project/release-sources')).sources
  } catch (e) {
    if (!catalog.isConnected || unauthorized(e)) return
    body.replaceChildren(message('项目列表读取失败，请刷新重试。'))
    return
  }
  if (!catalog.isConnected) return
  body.replaceChildren()
  if (!sources.length) {
    body.append(message('你参与的项目还没有绑定 Gitea 仓库。'))
    return
  }
  const groups = new Map()
  const queue = []
  for (const source of sources) {
    let group = groups.get(source.project_id)
    if (!group) {
      group = h('article', { class: 'release-project' },
        h('h2', {}, h('a', { href: boardLink(source.project_id), text: source.project_name })))
      groups.set(source.project_id, group)
      body.append(group)
    }
    const list = h('ul', { class: 'version-list', 'aria-label': source.repo + ' 的版本' })
    const footer = h('div', {}, message('正在读取版本…'))
    group.append(h('section', { class: 'release-repo' }, h('h3', { text: source.repo }), list, footer))
    async function loadPage(page) {
      if (!catalog.isConnected) return
      footer.replaceChildren(message('正在读取版本…'))
      try {
        const data = await api('GET', '/v1/project/release-sources/' + encodeURIComponent(source.upstream_id) + '/versions?page=' + page)
        if (!catalog.isConnected) return
        for (const version of data.versions) {
          const date = new Date(version.published_at)
          list.append(h('li', {}, h('a', { href: version.url, target: '_blank', rel: 'noopener noreferrer', text: version.tag }),
            version.name && version.name !== version.tag && h('span', { text: version.name }),
            version.prerelease && h('span', { class: 'chip', text: '预发布' }),
            version.published_at && !Number.isNaN(+date) && h('time', { datetime: version.published_at, text: date.toLocaleDateString('zh-CN') })))
        }
        footer.replaceChildren()
        if (data.next_page) footer.append(h('button', { class: 'btn', text: '更多版本', onclick: () => loadPage(data.next_page) }))
        else if (!list.children.length) footer.append(message('尚无已发布版本。'))
      } catch (e) {
        if (!catalog.isConnected || unauthorized(e)) return
        footer.replaceChildren(message('无法读取该仓库的版本，请检查仓库绑定和 Gitea 授权。'),
          h('button', { class: 'btn', text: '重试', onclick: () => loadPage(page) }))
      }
    }
    queue.push(() => loadPage(1))
  }
  let index = 0
  async function loadNext() {
    while (catalog.isConnected && index < queue.length) await queue[index++]()
  }
  await Promise.all(Array.from({ length: Math.min(4, queue.length) }, loadNext))
}
