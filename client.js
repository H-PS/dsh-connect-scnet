window.__ModuleLoader__.load({
  id: 'dsh-connect-scnet',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useState } = React

    const BASE = '/plugins/dsh-connect-scnet'

    async function request(path, options = {}) {
      const response = await fetch(`${BASE}${path}`, {
        method: options.method ?? 'GET',
        headers: options.body === undefined ? undefined : { 'content-type': 'application/json' },
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        cache: 'no-store',
      })
      const text = await response.text()
      let payload
      try {
        payload = text === '' ? {} : JSON.parse(text)
      } catch {
        throw new Error(`SCNet 接口返回了非 JSON 响应（HTTP ${response.status}）`)
      }
      if (!response.ok || payload?.ok === false) {
        throw new Error(payload?.error || `SCNet 接口 HTTP ${response.status}`)
      }
      return payload
    }

    function formatTokens(value) {
      const count = Number(value) || 0
      if (Math.abs(count) >= 100_000_000) return `${(count / 100_000_000).toFixed(2)} 亿`
      if (Math.abs(count) >= 10_000) return `${(count / 10_000).toFixed(1)} 万`
      return String(count)
    }

    function formatTime(value) {
      const time = Number(value) || 0
      if (time <= 0) return '从未'
      try {
        return new Date(time).toLocaleString('zh-CN', { hour12: false })
      } catch {
        return new Date(time).toISOString()
      }
    }

    function groupCredits(credits) {
      const groups = new Map()
      for (const credit of credits ?? []) {
        const id = credit.resourceId || '未知模型'
        const current = groups.get(id) ?? { resourceId: id, balance: 0, unit: credit.unit || 'MTOKENS', expireTime: '', count: 0 }
        current.balance += Number(credit.balance) || 0
        current.count += 1
        if (credit.expireTime && (current.expireTime === '' || credit.expireTime > current.expireTime)) current.expireTime = credit.expireTime
        groups.set(id, current)
      }
      return [...groups.values()].sort((left, right) => right.balance - left.balance)
    }

    const styles = {
      card: {
        display: 'grid',
        gap: '14px',
        padding: '18px',
        borderRadius: '14px',
        border: '1px solid rgba(127,127,127,0.22)',
        background: 'rgba(127,127,127,0.05)',
        color: 'inherit',
        fontSize: '13px',
        lineHeight: 1.6,
      },
      row: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap' },
      title: { fontSize: '16px', fontWeight: 650, letterSpacing: '0.01em' },
      badge: (ok) => ({
        display: 'inline-flex',
        alignItems: 'center',
        gap: '5px',
        padding: '2px 9px',
        borderRadius: '999px',
        fontSize: '11px',
        fontWeight: 600,
        color: ok ? '#137a3d' : '#8a5a00',
        background: ok ? 'rgba(30,160,80,0.14)' : 'rgba(220,150,0,0.16)',
        border: `1px solid ${ok ? 'rgba(30,160,80,0.25)' : 'rgba(220,150,0,0.25)'}`,
      }),
      box: {
        border: '1px solid rgba(127,127,127,0.18)',
        background: 'rgba(127,127,127,0.055)',
        borderRadius: '12px',
        padding: '12px 14px',
      },
      label: { fontSize: '11px', opacity: 0.62, letterSpacing: '0.04em' },
      value: { fontSize: '20px', fontWeight: 680, fontVariantNumeric: 'tabular-nums' },
      muted: { fontSize: '11px', opacity: 0.62 },
      button: (primary) => ({
        appearance: 'none',
        border: primary ? '1px solid transparent' : '1px solid rgba(127,127,127,0.28)',
        background: primary ? '#2f6bff' : 'rgba(127,127,127,0.08)',
        color: primary ? '#fff' : 'inherit',
        borderRadius: '9px',
        padding: '7px 13px',
        fontSize: '12px',
        fontWeight: 600,
        cursor: 'pointer',
      }),
      input: {
        width: '100%',
        boxSizing: 'border-box',
        padding: '8px 10px',
        borderRadius: '9px',
        border: '1px solid rgba(127,127,127,0.28)',
        background: 'rgba(127,127,127,0.06)',
        color: 'inherit',
        font: 'inherit',
      },
      error: {
        padding: '9px 11px',
        borderRadius: '9px',
        background: 'rgba(220,50,50,0.09)',
        border: '1px solid rgba(220,50,50,0.22)',
        color: '#c22',
        fontSize: '12px',
        whiteSpace: 'pre-wrap',
      },
      ok: {
        padding: '9px 11px',
        borderRadius: '9px',
        background: 'rgba(30,160,80,0.09)',
        border: '1px solid rgba(30,160,80,0.22)',
        color: '#137a3d',
        fontSize: '12px',
      },
      grid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: '10px' },
      split: { display: 'flex', gap: '8px', flexWrap: 'wrap' },
      table: { display: 'grid', gap: '7px' },
      tableRow: { display: 'flex', justifyContent: 'space-between', gap: '12px', paddingBottom: '7px', borderBottom: '1px solid rgba(127,127,127,0.12)' },
      footer: { display: 'flex', gap: '12px', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between' },
      link: { color: '#2f6bff', textDecoration: 'none', fontSize: '12px' },
    }

    function Button({ primary, children, onClick, disabled }) {
      return h('button', { style: { ...styles.button(primary), opacity: disabled ? 0.5 : 1 }, disabled, onClick }, children)
    }

    function ScnetCard() {
      const [data, setData] = useState(null)
      const [loading, setLoading] = useState(true)
      const [busy, setBusy] = useState('')
      const [error, setError] = useState('')
      const [notice, setNotice] = useState('')
      const [apiKey, setApiKey] = useState('')
      const [accountLabel, setAccountLabel] = useState('')
      const [accountCookie, setAccountCookie] = useState('')
      const [accountToken, setAccountToken] = useState('')
      const [accountAdvanced, setAccountAdvanced] = useState(false)
      const [advanced, setAdvanced] = useState(false)
      const [clientExe, setClientExe] = useState('')
      const [webLogin, setWebLogin] = useState(null)

      const load = useCallback(async (refresh) => {
        setLoading(true)
        setError('')
        try {
          const payload = await request(`/status${refresh ? '?refresh=1' : ''}`)
          setData(payload)
          setClientExe(payload?.client?.exe ?? payload?.config?.clientExe ?? '')
        } catch (loadError) {
          setError(loadError.message)
        } finally {
          setLoading(false)
        }
      }, [])

      useEffect(() => { load(false) }, [load])

      useEffect(() => {
        const status = webLogin?.status
        if (status !== 'starting' && status !== 'waiting') return undefined
        let stopped = false
        const poll = async () => {
          try {
            const next = await request('/browser-login')
            if (stopped) return
            setWebLogin(next)
            if (next.status === 'success') {
              setNotice(next.message || '网页登录成功，账号已添加')
              await load(false)
            } else if (next.status === 'failed' || next.status === 'cancelled') {
              setError(next.message || '网页登录未完成')
            }
          } catch (pollError) {
            if (!stopped) setError(pollError.message)
          }
        }
        void poll()
        const timer = setInterval(poll, 2500)
        return () => { stopped = true; clearInterval(timer) }
      }, [webLogin?.status, load])

      const run = useCallback(async (name, action, success) => {
        setBusy(name)
        setError('')
        setNotice('')
        try {
          const result = await action()
          setNotice(success(result))
          await load(false)
          return result
        } catch (actionError) {
          setError(actionError.message)
          return undefined
        } finally {
          setBusy('')
        }
      }, [load])

      const save = useCallback((patch) => run('save', () => request('/config', { method: 'POST', body: patch }), () => '设置已保存'), [run])
      const checkin = useCallback(() => run('checkin', () => request('/checkin', { method: 'POST' }), (result) => {
        const claimed = Number(result?.claimed) || 0
        const total = Number(result?.total) || 0
        if (total > 0) return claimed > 0 ? `签到完成：${claimed}/${total} 个账号已领取` : `签到完成，${total} 个账号暂未领取`
        return result?.mode === 'off' ? '自动签到已关闭' : '签到完成'
      }), [run])
      const importKey = useCallback(() => run('import', () => request('/import-key', { method: 'POST' }), (result) => `已导入账号 ${result?.name ?? '本机账号'}`), [run])
      const startWebLogin = useCallback(async (accountId = '') => {
        setError('')
        setNotice('')
        try {
          const result = await request('/browser-login', {
            method: 'POST',
            body: accountId ? { accountId } : {},
          })
          setWebLogin(result)
          setNotice(result?.message ?? '已打开网页登录窗口')
        } catch (loginError) {
          setError(loginError.message)
        }
      }, [])
      const cancelWebLogin = useCallback(async () => {
        try {
          const result = await request('/browser-login/cancel', { method: 'POST' })
          setWebLogin(result)
          setNotice('已取消网页登录')
        } catch (cancelError) {
          setError(cancelError.message)
        }
      }, [])
      const accountAction = useCallback((action, payload, success) => run(`account:${action}`, () => request('/accounts', {
        method: 'POST',
        body: { action, ...payload },
      }), success), [run])
      const addAccount = useCallback(async () => {
        const result = await accountAction('add', {
          account: {
            label: accountLabel.trim(),
            apiKey: apiKey.trim(),
            consoleCookie: accountCookie.trim(),
            consoleToken: accountToken.trim(),
          },
        }, (payload) => `已添加 ${payload?.account?.label ?? '账号'}`)
        if (result === undefined) return
        setAccountLabel('')
        setApiKey('')
        setAccountCookie('')
        setAccountToken('')
      }, [accountAction, accountCookie, accountLabel, accountToken, apiKey])

      const quota = data?.quota
      const credits = useMemo(() => groupCredits(quota?.credits), [quota])
      const daily = quota?.daily
      const today = data?.state?.today
      const accounts = data?.accounts ?? []
      const enabledAccounts = accounts.filter((account) => account.enabled !== false)
      const activeAccount = accounts.find((account) => account.active) ?? enabledAccounts[0] ?? accounts[0]
      const checkedAccounts = enabledAccounts.filter((account) => account.checkin?.ok && account.checkin?.day === today)
      const allChecked = enabledAccounts.length > 0 && checkedAccounts.length === enabledAccounts.length
      const webLoginRunning = webLogin?.status === 'starting' || webLogin?.status === 'waiting'
      const configured = Boolean(data?.configured) && accounts.length > 0
      const preferredModel = quota?.preferredModel || data?.config?.preferredModel || 'SCNet-Max'
      const preferredBalance = quota?.preferredModelBalance ?? 0
      const preferredCredit = credits.find((credit) => credit.resourceId === preferredModel)
      const otherCredits = credits.filter((credit) => credit.resourceId !== preferredModel)

      if (loading && data === null) {
        return h('div', { style: styles.card }, h('div', { style: styles.muted }, '正在读取 SCNet 状态…'))
      }

      return h('div', { style: styles.card },
        h('div', { style: styles.row },
          h('div', null,
            h('div', { style: styles.title }, 'SCNet 超算互联网'),
            h('div', { style: styles.muted }, '每日签到领 3000 万 Tokens · OpenAI 兼容模型接入'),
          ),
          h('div', { style: styles.split },
            h('span', { style: styles.badge(configured) }, configured ? '已配置' : '待配置'),
            h('span', { style: styles.badge(allChecked) }, allChecked ? '今日已全部签到' : '今日待签到'),
          ),
        ),

        error === '' ? null : h('div', { style: styles.error }, error),
        notice === '' ? null : h('div', { style: styles.ok }, notice),

        h('div', { style: styles.grid },
          h('div', { style: styles.box },
            h('div', { style: styles.label }, '当前账号免费额度'),
            h('div', { style: styles.value }, preferredBalance > 0 ? `${formatTokens(preferredBalance)} Tokens` : '暂无'),
            h('div', { style: styles.muted }, `${preferredModel} · ${preferredCredit?.expireTime ? `有效期至 ${preferredCredit.expireTime.slice(0, 10)}` : '签到后 7 天有效'}`),
          ),
          h('div', { style: styles.box },
            h('div', { style: styles.label }, '账号池签到'),
            h('div', { style: styles.value }, `${checkedAccounts.length}/${enabledAccounts.length}`),
            h('div', { style: styles.muted }, enabledAccounts.length === 0 ? '还没有启用的账号' : `上次操作 ${formatTime(data?.state?.lastCheckinAt)}`),
          ),
          h('div', { style: styles.box },
            h('div', { style: styles.label }, '当前账号'),
            h('div', { style: { ...styles.value, fontSize: '16px' } }, activeAccount?.label || quota?.user?.fullName || '未读取'),
            h('div', { style: styles.muted }, accounts.length > 1 ? `${accounts.length} 个账号 · ${activeAccount?.probe?.label ?? '未测试'}` : (data?.client?.running ? `客户端运行中 · PID ${data.client.pid ?? '-'}` : '客户端未运行')),
          ),
        ),

        h('div', { style: styles.row },
          h('div', null,
            h('div', { style: styles.label }, '模型额度'),
            h('div', { style: styles.muted }, '按模型汇总当前可用 Tokens；每日签到额度只用于 SCNet-Max。'),
          ),
          h('div', { style: styles.split },
            h(Button, { primary: true, onClick: checkin, disabled: busy !== '' }, busy === 'checkin' ? '签到中…' : '立即签到'),
            h(Button, { onClick: () => load(true), disabled: busy !== '' }, busy === '' && loading ? '刷新中…' : '刷新额度'),
          ),
        ),

        h('div', { style: styles.table },
          credits.length === 0
            ? h('div', { style: styles.muted }, '还没有读取到额度。点击「刷新额度」或「立即签到」。')
            : credits.slice(0, 8).map((credit) => h('div', { key: credit.resourceId, style: styles.tableRow },
              h('div', null,
                h('div', { style: { fontWeight: 600 } }, credit.resourceId),
                h('div', { style: styles.muted }, credit.expireTime ? `有效期至 ${credit.expireTime.slice(0, 10)}${credit.count > 1 ? ` · ${credit.count} 笔` : ''}` : (credit.count > 1 ? `${credit.count} 笔` : '')),
              ),
              h('div', { style: { textAlign: 'right', fontVariantNumeric: 'tabular-nums' } },
                h('div', { style: { fontWeight: 650 } }, `${formatTokens(credit.balance)} Tokens`),
                h('div', { style: styles.muted }, credit.unit || 'MTOKENS'),
              ),
            )),
        ),

        h('div', { style: { ...styles.box, display: 'grid', gap: '10px' } },
          h('div', { style: styles.row },
            h('div', null,
              h('div', { style: styles.label }, '多账号池'),
              h('div', { style: styles.muted }, '每个账号独立保存 Key 和网页登录 profile；额度只显示当前账号，切换账号后再查看，不在列表里逐个展开。'),
            ),
            h('div', { style: styles.split },
              h(Button, { onClick: importKey, disabled: busy !== '' || webLoginRunning }, busy === 'import' ? '读取中…' : '导入本机账号'),
              h(Button, { onClick: () => startWebLogin(), disabled: busy !== '' || webLoginRunning }, webLoginRunning ? '等待登录…' : '网页登录新账号'),
              h(Button, { primary: true, onClick: checkin, disabled: busy !== '' || webLoginRunning }, busy === 'checkin' ? '签到中…' : '全部签到'),
            ),
          ),

          h('label', { style: { display: 'flex', alignItems: 'center', gap: '7px', fontSize: '12px' } },
            h('input', {
              type: 'checkbox',
              checked: Boolean(data?.config?.accountPool),
              onChange: (event) => save({ accountPool: event.target.checked }),
            }),
            data?.config?.accountPool ? '自动轮换可用账号' : '只使用当前账号',
            h('span', { style: styles.muted }, data?.config?.accountPool ? '额度快到期优先，失败自动换号' : '关闭后不自动切换'),
          ),

          webLogin && webLogin.status !== 'idle'
            ? h('div', { style: { ...styles.box, padding: '9px 11px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px' } },
              h('div', null,
                h('div', { style: { fontWeight: 600 } }, webLogin.message || '网页登录'),
                h('div', { style: styles.muted }, `${webLogin.browser ? `${webLogin.browser} 独立登录窗口` : '浏览器'} · ${webLogin.accountLabel ? `正在更新 ${webLogin.accountLabel}` : '登录完成后自动添加账号'}`),
              ),
              webLoginRunning ? h(Button, { onClick: cancelWebLogin }, '取消登录') : null,
            )
            : null,

          accounts.length === 0
            ? h('div', { style: styles.muted }, '还没有账号。点击「网页登录新账号」或「导入本机账号」，也可以在下面粘贴 Key 添加。')
            : h('div', { style: styles.table }, accounts.map((account) => h('div', {
              key: account.id,
              style: { ...styles.box, padding: '10px 12px', display: 'grid', gap: '6px' },
            },
              h('div', { style: styles.row },
                h('div', null,
                  h('div', { style: { fontWeight: 650 } },
                    `${account.label}${account.active ? ' · 当前' : ''}${account.enabled === false ? ' · 已停用' : ''}`,
                  ),
                  h('div', { style: styles.muted },
                    `${account.apiKeyMasked || '未保存 Key'} · ${account.probe?.label ?? '未测试'}${account.hasConsoleSession
                      ? account.sessionExpired
                        ? (account.session?.renewable ? ' · 会话已过期，下次刷新自动从客户端续登' : ' · 控制台会话已过期，需重新登录一次')
                        : ' · 有控制台会话'
                      : ''}`,
                  ),
                  account.session?.renewError
                    ? h('div', { style: styles.muted }, `自动续登未成功：${account.session.renewError}`)
                    : null,
                  account.checkin?.error ? h('div', { style: { ...styles.error, marginTop: '5px', padding: '5px 8px' } }, account.checkin.error) : null,
                ),
                h('div', { style: styles.split },
                  h('label', { style: { display: 'flex', alignItems: 'center', gap: '4px', fontSize: '11px' } },
                    h('input', {
                      type: 'checkbox',
                      checked: account.enabled !== false,
                      onChange: (event) => accountAction('toggle', { id: account.id, enabled: event.target.checked }, () => '已更新账号状态'),
                    }),
                    '启用',
                  ),
                  account.active ? null : h(Button, {
                    onClick: () => accountAction('select', { id: account.id }, () => `已切换到 ${account.label}`),
                    disabled: busy !== '',
                  }, '使用'),
                  h(Button, {
                    onClick: () => startWebLogin(account.id),
                    disabled: busy !== '' || webLoginRunning,
                  }, webLoginRunning && webLogin?.accountId === account.id ? '登录中…' : '重新登录'),
                  h(Button, {
                    onClick: () => accountAction('reset', { id: account.id }, () => '已清除失败状态，下次请求会重新尝试'),
                    disabled: busy !== '',
                  }, '重试'),
                  h(Button, {
                    onClick: () => {
                      if (globalThis.confirm?.(`确认删除账号「${account.label}」？`) !== false) {
                        accountAction('remove', { id: account.id }, () => '账号已删除')
                      }
                    },
                    disabled: busy !== '',
                  }, '删除'),
                ),
              ),
              h('div', { style: styles.muted },
                account.checkin?.ok && account.checkin?.day === today
                  ? `今日已签到${account.checkin.at ? ` · ${formatTime(account.checkin.at)}` : ''}`
                  : '今日未签到',
              ),
            ))),

          h('div', { style: { borderTop: '1px solid rgba(127,127,127,0.14)', paddingTop: '10px', display: 'grid', gap: '7px' } },
            h('div', { style: styles.label }, '添加另一个账号'),
            h('div', { style: styles.split },
              h('input', {
                style: { ...styles.input, flex: '0 1 180px' },
                value: accountLabel,
                placeholder: '备注，例如：小号 / 活动账号',
                onChange: (event) => setAccountLabel(event.target.value),
              }),
              h('input', {
                style: { ...styles.input, flex: '1 1 260px' },
                type: 'password',
                value: apiKey,
                placeholder: '粘贴另一个账号的 sk-… Key',
                onChange: (event) => setApiKey(event.target.value),
              }),
              h(Button, {
                primary: true,
                disabled: busy !== '' || apiKey.trim() === '',
                onClick: addAccount,
              }, busy === 'account:add' ? '添加中…' : '添加账号'),
              h(Button, { onClick: () => setAccountAdvanced(!accountAdvanced) }, accountAdvanced ? '收起会话' : '控制台会话'),
            ),
            accountAdvanced ? h('div', { style: styles.split },
              h('input', {
                style: { ...styles.input, flex: '1 1 240px' },
                type: 'password',
                value: accountCookie,
                placeholder: '可选：控制台 Cookie（jsessionid=…; Token=…）',
                onChange: (event) => setAccountCookie(event.target.value),
              }),
              h('input', {
                style: { ...styles.input, flex: '1 1 240px' },
                type: 'password',
                value: accountToken,
                placeholder: '可选：控制台 Token 请求头',
                onChange: (event) => setAccountToken(event.target.value),
              }),
            ) : null,
            h('div', { style: styles.muted }, '只填 Key 可以调用模型；Cookie + Token 用于该账号的额度读取和自动签到，不会显示在页面。'),
          ),
        ),

        h('div', { style: styles.footer },
          h('label', { style: { display: 'flex', alignItems: 'center', gap: '7px', fontSize: '12px' } },
            h('input', {
              type: 'checkbox',
              checked: Boolean(data?.config?.autoCheckin),
              onChange: (event) => save({ autoCheckin: event.target.checked }),
            }),
            '每天自动签到',
          ),
          h('div', { style: styles.split },
            h('select', {
              style: { ...styles.input, width: 'auto', padding: '6px 9px' },
              value: data?.config?.checkinMode ?? 'client',
              onChange: (event) => save({ checkinMode: event.target.value }),
            },
              h('option', { value: 'client' }, '签到方式：客户端'),
              h('option', { value: 'cookie' }, '签到方式：Cookie'),
              h('option', { value: 'off' }, '签到方式：关闭'),
            ),
            h(Button, { onClick: () => setAdvanced(!advanced) }, advanced ? '收起高级' : '高级'),
            h('a', { style: styles.link, href: 'https://www.scnet.cn/ui/console/index.html#/llm/apikeys', target: '_blank', rel: 'noreferrer' }, '打开控制台 →'),
          ),
        ),

        advanced ? h('div', { style: { ...styles.box, display: 'grid', gap: '8px' } },
          h('div', { style: styles.label }, '客户端路径'),
          h('div', { style: styles.split },
            h('input', {
              style: { ...styles.input, flex: '1 1 300px' },
              value: clientExe,
              placeholder: 'D:\\scn\\scnet-client\\计算服务.exe',
              onChange: (event) => setClientExe(event.target.value),
            }),
            h(Button, { onClick: () => save({ clientExe }) }, '保存路径'),
          ),
          h('div', { style: styles.muted }, `CLI：${data?.client?.cliExists ? '已找到' : '未找到'} · 可执行文件：${data?.client?.exeExists ? '已找到' : '未找到'}`),
          data?.quotaError ? h('div', { style: styles.error }, data.quotaError) : null,
          data?.state?.lastError ? h('div', { style: styles.error }, data.state.lastError) : null,
        ) : null,
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const register = (slotName, descriptor) => {
          try {
            ctx.slots.inject(slotName, () => ctx.slots.register(descriptor, ScnetCard))
          } catch (error) {
            console.error('[dsh-connect-scnet] card registration failed:', error)
          }
        }
        register('settings.section', {
          name: 'settings.section',
          id: 'dsh-connect-scnet',
          order: 38,
          label: () => 'SCNet',
          inject: () => ({ close: () => {} }),
        })
        register('plugins.bundle.config', {
          name: 'plugins.bundle.config',
          key: 'dsh-connect-scnet',
          priority: 30,
        })
        register('plugins.row.config', {
          name: 'plugins.row.config',
          key: 'dsh-connect-scnet#dsh-connect-scnet',
          priority: 30,
        })
      },
    }
  },
})
