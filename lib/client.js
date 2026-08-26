window.__ModuleLoader__.load({
  id: "dsh-workspace-sidebar",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
    var React = require("react");

    function insertCss(css) {
      if (typeof document === "undefined") return function () {};
      var tag = document.createElement("style");
      tag.dataset.plugin = "dsh-workspace-sidebar";
      tag.textContent = css;
      document.head.appendChild(tag);
      return function () { tag.remove(); };
    }

    function apiCall(method, args, signal) {
      return fetch("/wspan/api/" + method, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(args || {}),
        signal: signal
      }).then(function (r) { return r.json(); }).then(function (j) {
        if (j && j.ok === true) return j.value;
        return { ok: false, error: (j && j.error && j.error.message) || "请求失败" };
      }).catch(function (err) {
        return { ok: false, error: (err && err.message) || String(err) };
      });
    }

// ═══════════════════ sidechat 时间线（移植 better sidechat-transcript.ts） ═══════════════════
    function blockText(content) {
      const out = []
      for (const block of Array.isArray(content) ? content : []) {
        if (block && block.type === 'text' && typeof block.text === 'string') out.push(block.text)
      }
      return out.length ? out.join('\n\n') : '…'
    }

    function resultTextOf(data) {
      const out = []
      const result = data && data.result
      for (const block of Array.isArray(result) ? result : []) {
        if (block && block.type === 'tool-result' && Array.isArray(block.content)) {
          for (const inner of block.content) {
            if (inner && inner.type === 'text' && typeof inner.text === 'string') out.push(inner.text)
          }
        }
      }
      return out.join('\n')
    }

    function lastSeedEndEntry(events) {
      for (let i = events.length - 1; i >= 0; i--) {
        const ev = entryEvent(events[i])
        if (ev && ev.type === 'session/end-seed') return i
      }
      return -1
    }

    function toolArgsSummary(args) {
      if (typeof args !== 'string' || args === '') return ''
      let obj = null
      try { obj = JSON.parse(args) } catch (e) { obj = null }
      let pick = ''
      if (obj && typeof obj === 'object') {
        const keys = ['command', 'file_path', 'path', 'pattern', 'query', 'url', 'prompt']
        for (const k of keys) {
          if (typeof obj[k] === 'string' && obj[k] !== '') { pick = obj[k]; break }
        }
      }
      const flat = String(pick || args).replace(/\s+/g, ' ').trim()
      return flat.length > 80 ? flat.slice(0, 80) + '…' : flat
    }

    // 上下文注入消息的结构性识别：source.kind !== 'user'（boundary/快照），或文本以 boundary 开头。
    function isContextInjectionMessage(data) {
      if (!data || !data.source) return false
      if (data.source.kind && data.source.kind !== 'user') return true
      return blockText(data.content).indexOf('Side conversation boundary') === 0
    }

    // history 条目可能是 {event: SessionEvent} 包装或裸 SessionEvent，统一取事件本体。
    function entryEvent(entry) {
      if (!entry || typeof entry !== 'object') return undefined
      return entry && entry.event ? entry.event : entry
    }

    // 事件 → 行映射：只处理 user/message、assistant/chunk、assistant/message、tool/call、tool/result；
    // seq <= seedBoundary 的继承日志整段裁掉；assistant/message 按 (turn,step) 整组替换流式行。
    function transcriptRows(entries, seedBoundarySeq) {
      const rows = []
      const streamKeys = new Map()
      const callRows = new Map()
      for (const entry of entries) {
        const event = entryEvent(entry)
        if (!event || typeof event.seq !== 'number') continue
        if (typeof seedBoundarySeq === 'number' && typeof event.seq === 'number' && event.seq <= seedBoundarySeq) continue
        const type = event.type
        const data = event.data || {}
        if (type === 'user/message') {
          const text = blockText(data.content)
          if (isContextInjectionMessage(data)) {
            if (data.source && data.source.kind === 'user' && text.indexOf('Side conversation boundary') === 0) {
              rows.push({ kind: 'injection', seq: event.seq, text: 'Side conversation boundary' })
              const rest = text.slice('Side conversation boundary'.length).replace(/^\s*\n+/, '')
              if (rest.trim() !== '') rows.push({ kind: 'user', seq: event.seq, text: rest })
            } else {
              rows.push({ kind: 'injection', seq: event.seq, text: text })
            }
          } else {
            rows.push({ kind: 'user', seq: event.seq, text: text })
          }
        } else if (type === 'assistant/chunk') {
          const chunk = data.chunk || {}
          let kind
          if (chunk.type === 'text-delta') kind = 'assistant'
          else if (chunk.type === 'reasoning-delta') kind = 'reasoning'
          else continue
          const text = chunk.text
          if (typeof text !== 'string' || text === '' || text === null) continue
          const key = String(data.turn) + ':' + String(data.step) + ':' + String(chunk.index) + ':' + kind
          const existing = streamKeys.get(key)
          if (existing !== undefined && rows[existing] && rows[existing].kind === kind && rows[existing].settled !== true) {
            rows[existing].text += text
          } else {
            streamKeys.set(key, rows.length)
            rows.push({ kind: kind, seq: event.seq, text: text, settled: false })
          }
        } else if (type === 'assistant/message') {
          const prefix = String(data.turn) + ':' + String(data.step) + ':'
          const streamed = []
          for (const kv of streamKeys) if (kv[0].indexOf(prefix) === 0) streamed.push(kv[1])
          const message = data && data.message && Array.isArray(data.message.content) ? data.message : undefined
          const contentBlocks = message ? message.content : (Array.isArray(data.content) ? data.content : [])
          const settled = []
          for (const block of contentBlocks) {
            if (!block) continue
            if (block.type === 'reasoning' && typeof block.text === 'string' && block.text !== '') settled.push({ kind: 'reasoning', seq: event.seq, text: block.text, settled: true })
            else if (block.type === 'text' && typeof block.text === 'string' && block.text !== '') settled.push({ kind: 'assistant', seq: event.seq, text: block.text, settled: true })
          }
          if (streamed.length === 0) {
            rows.push.apply(rows, settled)
          } else {
            const min = Math.min.apply(null, streamed)
            const delta = settled.length - streamed.length
            rows.splice(min, streamed.length)
            rows.splice.apply(rows, [min, 0].concat(settled))
            for (const kv of Array.from(streamKeys)) {
              if (kv[0].indexOf(prefix) === 0) streamKeys.delete(kv[0])
              else if (kv[1] > min) streamKeys.set(kv[0], kv[1] + delta)
            }
            for (const kv of Array.from(callRows)) {
              if (kv[1] > min) callRows.set(kv[0], kv[1] + delta)
            }
          }
        } else if (type === 'tool/call') {
          const callId = data.callId
          const name = typeof data.name === 'string' ? data.name : 'tool'
          const args = typeof data.arguments === 'string' ? data.arguments : undefined
          if (typeof callId === 'string') callRows.set(callId, rows.length)
          rows.push({ kind: 'tool', seq: event.seq, name: name, failed: false, args: args, resultText: undefined, executing: true })
        } else if (type === 'tool/result') {
          const src = data.message && data.message.source && data.message.source.source
          const callId = src && typeof src.callId === 'string' ? src.callId : undefined
          const idx = callId !== undefined ? callRows.get(callId) : undefined
          const failed = data.error !== undefined
          const resultText = resultTextOf(data)
          if (idx !== undefined && rows[idx]) {
            rows[idx].failed = rows[idx].failed || failed
            if (resultText) rows[idx].resultText = resultText
            rows[idx].executing = false
          } else if (failed || resultText) {
            rows.push({ kind: 'tool', seq: event.seq, name: callId ? 'tool:' + callId.slice(0, 8) : 'tool', failed: failed, args: undefined, resultText: resultText, executing: false })
          }
        }
      }
      return rows
    }

    // 按 event.seq 合并（newest wins），升序输出。
    function mergeBySeqEntries(previous, incoming) {
      const map = new Map()
      for (const e of previous) { const ev = entryEvent(e); if (ev && typeof ev.seq === 'number') map.set(ev.seq, e) }
      for (const e of incoming) { const ev = entryEvent(e); if (ev && typeof ev.seq === 'number') map.set(ev.seq, e) }
      return Array.from(map.values()).sort(function (a, b) { return entryEvent(a).seq - entryEvent(b).seq })
    }

    // 冷首挂：按 beforeSeq 回翻直到遇到 session/end-seed（够了即停）。
    async function collectOwnEvents(fetchPage, pageCap) {
      const entries = []
      let seedBoundary = 0
      let beforeSeq = undefined
      const cap = pageCap || 40
      for (let i = 0; i < cap; i++) {
        let page
        try { page = await fetchPage(beforeSeq) } catch (e) { break }
        if (!page || !Array.isArray(page.events) || page.events.length === 0) break
        const marker = lastSeedEndEntry(page.events)
        if (marker >= 0) {
          seedBoundary = entryEvent(page.events[marker]).seq
          entries.unshift.apply(entries, page.events.slice(marker))
          break
        }
        entries.unshift.apply(entries, page.events)
        if (page.hasMore !== true) break
        beforeSeq = entryEvent(page.events[0]).seq
      }
      return { seedBoundary: seedBoundary, entries: entries }
    }

// 工作区侧边栏插件 — Client 半（动态 Cordis 插件的 code.client 函数体源码）
// 重新加载方式：读本文件全文 → cordis_define({ code: { client: <全文> } }) → cordis_run。

const KEYWORDS = {}
'const let var function return if else for while do switch case break continue new class extends super this null undefined true false import export from async await try catch finally throw typeof instanceof in of delete void yield static get set'.split(' ').forEach(function (w) { KEYWORDS[w] = true })

const TOKEN_RE = /(\/\/[^\n]*|\/\*[\s\S]*?\*\/|#[^\n]*|<!--[\s\S]*?-->)|("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`)|\b([A-Za-z_$][A-Za-z0-9_$]*|\d+(?:\.\d+)?)\b/g

function highlightLine(line) {
  TOKEN_RE.lastIndex = 0
  const toks = []
  let last = 0
  let m
  while ((m = TOKEN_RE.exec(line)) !== null) {
    if (m.index > last) toks.push({ c: '', t: line.slice(last, m.index) })
    const full = m[0]
    let c
    if (m[1] !== undefined) c = 'cmt'
    else if (m[2] !== undefined) c = 'str'
    else if (/^\d/.test(full)) c = 'num'
    else if (KEYWORDS[full]) c = 'kw'
    else c = ''
    toks.push({ c: c, t: full })
    last = m.index + full.length
  }
  if (last < line.length) toks.push({ c: '', t: line.slice(last) })
  return toks
}

/* 层级契约（对齐 DSH 浮层栈，见 dsh-better-sidebar skin-compat 设计）：AppFrame 20、面板 25（低于 cordis 动态插件面板 30，工作台不遮其清单/审批面）、折叠簇 45，DSH 浮层 100+（Modal 1000）。surface 只用 --dsw-alias-* 语义令牌，绝不消费 --dsw-specific-sidebar-fill（宿主左导航专属）。 */
const CSS = `.wspan-root{position:fixed;inset:0;pointer-events:none;z-index:25;}
.wspan-root[data-dsh-wspan-degraded]{position:absolute;}
.wspan-backdrop{position:absolute;inset:0;pointer-events:auto;}
.wspan-panel{position:absolute;right:0;top:0;bottom:0;background:var(--dsw-alias-bg-layer-1);border-left:1px solid var(--dsw-alias-border-l1);box-shadow:-10px 0 30px rgba(0,0,0,.15);display:flex;flex-direction:column;pointer-events:auto;color:var(--dsw-alias-label-primary);font-family:ui-sans-serif,system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;font-size:13px;overflow:hidden;}
.wspan-handle{position:absolute;left:0;top:0;bottom:0;width:8px;cursor:col-resize;touch-action:none;z-index:10;background:transparent;}
.wspan-handle:hover{background:var(--dsw-alias-border-l2);}
.wspan-head{display:flex;align-items:center;gap:8px;padding:8px 10px;border-bottom:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);flex:none;}
.wspan-title{font-weight:600;font-size:13px;white-space:nowrap;}
.wspan-tabs{display:flex;gap:2px;margin-left:auto;background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l1);border-radius:6px;padding:2px;}
.wspan-tab{border:0;background:transparent;color:var(--dsw-alias-label-secondary);padding:3px 8px;border-radius:4px;cursor:pointer;font-size:12px;line-height:1.4;white-space:nowrap;}
.wspan-tab:hover{color:var(--dsw-alias-label-primary);}
.wspan-tab.wspan-active{background:var(--dsw-alias-brand-primary);color:#fff;}
.wspan-collapse{border:0;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;font-size:14px;padding:2px 6px;border-radius:4px;flex:none;}
.wspan-collapse:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);}
.wspan-body{flex:1;display:flex;min-height:0;min-width:0;}
.wspan-detail{flex:1;min-width:0;display:flex;flex-direction:column;border-right:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-base);}
.wspan-explorer{flex:1;min-width:0;display:flex;flex-direction:column;overflow:hidden;background:var(--dsw-alias-bg-layer-1);}
.wspan-divider{flex:0 0 6px;cursor:col-resize;touch-action:none;background:transparent;}
.wspan-divider:hover{background:var(--dsw-alias-border-l2);}
.wspan-explorer-top{flex:1;min-height:80px;display:flex;flex-direction:column;overflow:hidden;}
.wspan-git-divider{flex:0 0 6px;cursor:row-resize;touch-action:none;background:transparent;}
.wspan-git-divider:hover{background:var(--dsw-alias-border-l2);}
.wspan-git{display:flex;flex-direction:column;overflow:hidden;border-top:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-base);}
.wspan-git-head{display:flex;align-items:center;gap:6px;padding:5px 10px;border-bottom:1px solid var(--dsw-alias-border-l1);font-size:12px;color:var(--dsw-alias-label-secondary);flex:none;}
.gitlog{flex:1;overflow:auto;padding:4px 0;font-size:12px;line-height:1.55;}
.gitlog-row{display:flex;align-items:baseline;white-space:nowrap;padding:1px 8px;cursor:pointer;}
.gitlog-row:hover{background:var(--dsw-alias-bg-layer-2);}
.gitlog-graph{font-family:ui-monospace,Consolas,'SFMono-Regular',monospace;white-space:pre;color:var(--dsw-alias-label-secondary);flex:none;}
.gitlog-ref{color:var(--dsw-alias-state-warn-primary);white-space:nowrap;flex:none;margin-right:4px;background:rgba(212,167,44,.14);border-radius:3px;padding:0 4px;font-size:10.5px;line-height:1.5;}
.gitlog-subject{color:var(--dsw-alias-label-primary);overflow:hidden;text-overflow:ellipsis;flex:1;min-width:0;}
.gitlog-time{color:var(--dsw-alias-label-secondary);font-size:11px;flex:none;white-space:nowrap;padding-left:8px;}
.wspan-tip{position:fixed;z-index:9999;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1);border-radius:6px;padding:8px 10px;max-width:380px;box-shadow:0 4px 16px rgba(0,0,0,.2);pointer-events:none;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-primary);}
.wspan-tip-author{font-weight:600;margin-bottom:2px;}
.wspan-tip-time{color:var(--dsw-alias-label-secondary);font-size:11px;margin-bottom:4px;}
.wspan-tip-msg{white-space:pre-wrap;word-break:break-word;}
.wspan-detail-head{display:flex;align-items:center;gap:6px;padding:6px 10px;border-bottom:1px solid var(--dsw-alias-border-l1);font-family:ui-monospace,Consolas,'SFMono-Regular',monospace;font-size:12px;min-width:0;flex:none;}
.wspan-detail-name{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600;}
.wspan-detail-close{border:0;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;font-size:13px;flex:none;}
.wspan-detail-close:hover{color:var(--dsw-alias-label-primary);}
.wspan-note{padding:8px 10px;color:var(--dsw-alias-label-secondary);font-size:12px;white-space:pre-wrap;word-break:break-word;}
.wspan-err{color:var(--dsw-alias-state-error-primary);}
.wspan-breadcrumb{padding:6px 10px;font-family:ui-monospace,Consolas,monospace;font-size:11px;color:var(--dsw-alias-label-secondary);border-bottom:1px solid var(--dsw-alias-border-l1);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;background:var(--dsw-alias-bg-layer-2);flex:none;}
.wspan-search{padding:6px 10px;border-bottom:1px solid var(--dsw-alias-border-l1);flex:none;}
.wspan-search-input{width:100%;box-sizing:border-box;background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l2);border-radius:4px;color:var(--dsw-alias-label-primary);font-size:12px;padding:4px 8px;outline:none;}
.wspan-search-input:focus{border-color:var(--dsw-alias-brand-primary);}
.wspan-tree{flex:1;overflow:auto;padding:4px 0;}
.wspan-row{display:flex;align-items:center;gap:5px;padding:3px 8px 3px 0;cursor:pointer;white-space:nowrap;line-height:1.5;}
.wspan-row:hover{background:var(--dsw-alias-bg-layer-2);}
.wspan-arrow{width:12px;color:var(--dsw-alias-label-secondary);font-size:10px;flex:none;text-align:center;}
.wspan-ico{flex:none;font-size:12px;}
.wspan-name{overflow:hidden;text-overflow:ellipsis;font-size:12.5px;}
.wspan-more{border:0;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;font-size:13px;padding:0 6px;border-radius:4px;flex:none;opacity:0;}
.wspan-row:hover .wspan-more{opacity:1;}
.wspan-more:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);}
.wspan-at{border:0;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;font-size:13px;padding:0 6px;border-radius:4px;flex:none;margin-left:auto;opacity:0;}
.wspan-row:hover .wspan-at{opacity:1;}
.wspan-at:hover{color:var(--dsw-alias-brand-primary);background:var(--dsw-alias-bg-base);}
.wspan-filemenu{display:flex;align-items:center;gap:6px;padding:3px 8px;white-space:nowrap;}
.wspan-menu-btn{border:0;background:transparent;color:var(--dsw-alias-label-primary);cursor:pointer;font-size:12px;padding:3px 8px;border-radius:4px;white-space:nowrap;}
.wspan-menu-btn:hover{background:var(--dsw-alias-bg-layer-2);}
.wspan-menu-btn.wspan-danger{color:var(--dsw-alias-state-error-primary);}
/* 「⋯」悬浮下拉菜单（对齐 DSH 自身行尾三点菜单的交互：点击弹出、点外部关闭） */
.wspan-popmenu{position:fixed;z-index:60;min-width:158px;padding:4px;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:6px;box-shadow:0 4px 16px rgba(0,0,0,.22);display:flex;flex-direction:column;gap:2px;pointer-events:auto;}
.wspan-popmenu .wspan-menu-btn{text-align:left;padding:6px 12px;}
.wspan-popmenu .wspan-menu-btn:hover{background:var(--dsw-alias-bg-base);box-shadow:0 1px 6px rgba(0,0,0,.16);}
.wspan-rename-input{flex:1;min-width:0;background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l2);border-radius:4px;color:var(--dsw-alias-label-primary);font-size:12px;padding:2px 6px;}
.wspan-confirm-text{color:var(--dsw-alias-label-secondary);font-size:12px;}
.wspan-diff-head{display:flex;align-items:center;gap:6px;padding:6px 10px;border-bottom:1px solid var(--dsw-alias-border-l1);font-size:12px;color:var(--dsw-alias-label-secondary);flex:none;}
.wspan-refresh{border:0;background:transparent;color:var(--dsw-alias-brand-primary);cursor:pointer;font-size:11px;margin-left:auto;flex:none;}
.wspan-diff-sec{padding:6px 10px 2px;font-size:11px;font-weight:700;color:var(--dsw-alias-label-secondary);}
.wspan-badge{flex:none;font-size:10px;font-weight:700;padding:1px 5px;border-radius:4px;min-width:16px;text-align:center;}
.wspan-badge-U{background:rgba(46,160,67,.15);color:var(--dsw-alias-state-success-primary);}
.wspan-badge-M{background:rgba(212,167,44,.15);color:var(--dsw-alias-state-warn-primary);}
.wspan-badge-D{background:rgba(248,81,73,.15);color:var(--dsw-alias-state-error-primary);}
.wspan-code{overflow:auto;flex:1;font-family:ui-monospace,Consolas,'SFMono-Regular',monospace;font-size:12px;line-height:1.55;padding:8px 0;}
.wspan-code-line{display:flex;}
.wspan-ln{flex:none;width:44px;text-align:right;padding:0 10px 0 0;color:var(--dsw-alias-label-secondary);user-select:none;opacity:.6;}
.wspan-code-text{white-space:pre-wrap;overflow-wrap:anywhere;}
.wspan-tok-kw{color:#7c3aed;}
.wspan-tok-str{color:#059669;}
.wspan-tok-cmt{color:var(--dsw-alias-label-secondary);font-style:italic;}
.wspan-tok-num{color:#d97706;}
.wspan-diff{overflow:auto;flex:1;font-family:ui-monospace,Consolas,'SFMono-Regular',monospace;font-size:12px;line-height:1.55;padding:8px 0;}
.wspan-ss{overflow:auto;flex:1;font-family:ui-monospace,Consolas,'SFMono-Regular',monospace;font-size:12px;line-height:1.55;padding:8px 0;}
.ss-head{display:flex;border-bottom:1px solid var(--dsw-alias-border-l1);font-weight:600;color:var(--dsw-alias-label-secondary);position:sticky;top:0;background:var(--dsw-alias-bg-layer-2);}
.ss-head .ss-left,.ss-head .ss-right{padding:4px 10px;}
.ss-row{display:flex;min-width:0;}
.ss-left,.ss-right{flex:1;display:flex;min-width:0;}
.ss-left{border-right:1px solid var(--dsw-alias-border-l1);}
.ss-ln{flex:none;width:40px;text-align:right;padding:0 8px 0 0;color:var(--dsw-alias-label-secondary);user-select:none;opacity:.6;}
.ss-text{white-space:pre-wrap;overflow-wrap:anywhere;flex:1;overflow:hidden;}
.ss-del{background:rgba(248,81,73,.12);color:var(--dsw-alias-state-error-primary);}
.ss-add{background:rgba(46,160,67,.12);color:var(--dsw-alias-state-success-primary);}
.ss-empty{background:rgba(128,128,128,.05);}
.wspan-df-file{display:flex;align-items:baseline;gap:8px;padding:8px 10px 2px;font-weight:600;font-family:ui-monospace,Consolas,'SFMono-Regular',monospace;font-size:12px;min-width:0;}
.wspan-df-path{color:var(--dsw-alias-label-primary);overflow:hidden;text-overflow:ellipsis;}
.wspan-df-old{color:var(--dsw-alias-label-secondary);font-weight:400;font-size:11px;}
.wspan-df-tag{flex:none;font-size:10px;font-weight:700;padding:1px 5px;border-radius:4px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);}
.wspan-df-hunk{padding:2px 10px;color:var(--dsw-alias-brand-primary);font-size:11.5px;white-space:pre-wrap;overflow-wrap:anywhere;}
.wspan-df-line{display:flex;white-space:pre-wrap;overflow-wrap:anywhere;min-width:0;}
.wspan-df-num{flex:none;width:40px;text-align:right;padding:0 8px 0 0;color:var(--dsw-alias-label-secondary);user-select:none;opacity:.6;}
.wspan-df-text{flex:1;min-width:0;}
.wspan-df-add{background:rgba(46,160,67,.12);color:var(--dsw-alias-state-success-primary);}
.wspan-df-del{background:rgba(248,81,73,.12);color:var(--dsw-alias-state-error-primary);}
.wspan-df-meta{color:var(--dsw-alias-label-secondary);padding:0 10px;white-space:pre-wrap;overflow-wrap:anywhere;font-size:11px;}
.wspan-df-expand{display:block;width:100%;border:0;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-brand-primary);cursor:pointer;padding:4px 10px;font-size:12px;text-align:left;}
.wspan-df-expand:hover{background:var(--dsw-alias-bg-base);}
.wspan-md{overflow:auto;flex:1;padding:12px 16px;font-size:13px;line-height:1.7;word-break:break-word;}
.wspan-md h1,.wspan-md h2,.wspan-md h3,.wspan-md h4,.wspan-md h5,.wspan-md h6{font-weight:600;line-height:1.3;margin:1.2em 0 .5em;}
.wspan-md h1{font-size:1.6em;border-bottom:1px solid var(--dsw-alias-border-l1);padding-bottom:.3em;}
.wspan-md h2{font-size:1.4em;border-bottom:1px solid var(--dsw-alias-border-l1);padding-bottom:.25em;}
.wspan-md h3{font-size:1.2em;}
.wspan-md h4{font-size:1.05em;}
.wspan-md h5{font-size:1em;}
.wspan-md h6{font-size:.9em;color:var(--dsw-alias-label-secondary);}
.wspan-md p{margin:.6em 0;}
.wspan-md a{color:var(--dsw-alias-brand-primary);text-decoration:none;}
.wspan-md a:hover{text-decoration:underline;}
.wspan-md ul,.wspan-md ol{margin:.5em 0;padding-left:1.6em;}
.wspan-md li{margin:.25em 0;}
.wspan-md blockquote{border-left:3px solid var(--dsw-alias-border-l2);margin:.6em 0;padding:2px 12px;color:var(--dsw-alias-label-secondary);}
.wspan-md pre{background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1);border-radius:6px;padding:10px 12px;overflow:auto;margin:.6em 0;font-family:ui-monospace,Consolas,'SFMono-Regular',monospace;font-size:12px;line-height:1.5;}
.wspan-md code{font-family:ui-monospace,Consolas,'SFMono-Regular',monospace;font-size:.92em;background:var(--dsw-alias-bg-layer-2);padding:1px 5px;border-radius:4px;}
.wspan-md pre code{background:transparent;padding:0;}
.wspan-md hr{border:0;border-top:1px solid var(--dsw-alias-border-l1);margin:1em 0;}
.wspan-md del{opacity:.7;}
.wspan-md img{max-width:100%;}
.wspan-md table{border-collapse:collapse;margin:.8em 0;display:block;overflow-x:auto;}
.wspan-md th,.wspan-md td{border:1px solid var(--dsw-alias-border-l1);padding:6px 10px;text-align:left;}
.wspan-md th{background:var(--dsw-alias-bg-layer-2);font-weight:600;}
.wspan-md-task{list-style:none;}
.wspan-md-task input[type=checkbox]{margin-right:6px;}
.wspan-html{flex:1;min-height:0;display:flex;flex-direction:column;}
.wspan-html iframe{flex:1;border:0;background:#fff;width:100%;height:100%;}
/* HTML 预览沙箱状态条（对标 better-sidebar SandboxStatusBar：默认沙箱 + 组件态临时解锁） */
.wspan-sb{display:flex;align-items:center;gap:6px;padding:3px 10px;font-size:12px;border-bottom:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-1);}
.wspan-sb-dot{width:8px;height:8px;border-radius:50%;background:#16a34a;flex:none;}
.wspan-sb-off .wspan-sb-dot{background:#dc2626;}
.wspan-sb-text{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.wspan-sb-btn{border:0;background:transparent;color:var(--dsw-alias-label-primary);cursor:pointer;font-size:12px;padding:2px 8px;border-radius:4px;flex:none;}
.wspan-sb-btn:hover{background:var(--dsw-alias-bg-layer-2);}
.wspan-img{flex:1;overflow:auto;display:flex;align-items:center;justify-content:center;background:var(--dsw-alias-bg-base);padding:8px;}
.wspan-img img{max-width:100%;max-height:100%;object-fit:contain;}
.wspan-pdf{flex:1;min-height:0;display:flex;}
.wspan-pdf iframe{flex:1;border:0;background:#fff;width:100%;height:100%;}
.wspan-mini{border:0;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;font-size:12px;padding:0 4px;border-radius:3px;flex:none;opacity:0;line-height:1.6;}
.wspan-row:hover .wspan-mini{opacity:1;}
.wspan-mini:hover{color:var(--dsw-alias-brand-primary);background:var(--dsw-alias-bg-base);}
.wspan-mini.wspan-danger:hover{color:var(--dsw-alias-state-error-primary);}
.wspan-commit{display:flex;gap:6px;padding:6px 10px;border-bottom:1px solid var(--dsw-alias-border-l1);flex:none;}
.wspan-commit-input{flex:1;min-width:0;background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l2);border-radius:4px;color:var(--dsw-alias-label-primary);font-size:12px;padding:4px 8px;outline:none;}
.wspan-commit-input:focus{border-color:var(--dsw-alias-brand-primary);}
.wspan-commit-btn{border:0;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);cursor:pointer;font-size:12px;padding:2px 10px;border-radius:4px;flex:none;}
.wspan-commit-btn:hover{background:var(--dsw-alias-bg-base);}
.wspan-commit-btn.wspan-primary{background:var(--dsw-alias-brand-primary);color:#fff;}
.wspan-collapsed{position:fixed;top:96px;right:0;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-right:0;border-radius:6px 0 0 6px;padding:10px 6px;cursor:pointer;pointer-events:auto;z-index:45;color:var(--dsw-alias-label-secondary);writing-mode:vertical-rl;font-size:12px;letter-spacing:2px;}
.wspan-collapsed:hover{color:var(--dsw-alias-brand-primary);}
/* 会话区推挤（借鉴 dsh-better-sidebar layout.css）：data 属性复合选择器为主——0.1.x 的
   [data-pane="conversation"] 与 rc.8 的 [data-slot="conversation"] 双保险锚定同一中心列，
   哈希类名 .pI_x6G_centerCol 仅作兜底；宽度走 --dsh-wspan-push 变量（写 <html>），
   非拖拽时带过渡，拖拽与 reduced-motion 时关停过渡让布局跟手。 */
#root [data-dsh-frame] > [data-pane="conversation"],
#root :has(> [data-slot="conversation"]),
.pI_x6G_centerCol{margin-right:var(--dsh-wspan-push,0px)!important;min-width:0;overflow-wrap:anywhere;transition:margin-right var(--ds-transition-duration-slow,300ms) var(--ds-ease-in-out,ease);}
body[data-dsh-wspan-dragging] #root [data-dsh-frame] > [data-pane="conversation"],
body[data-dsh-wspan-dragging] #root :has(> [data-slot="conversation"]),
body[data-dsh-wspan-dragging] .pI_x6G_centerCol{transition:none!important;}
@media (prefers-reduced-motion:reduce){#root [data-dsh-frame] > [data-pane="conversation"],#root :has(> [data-slot="conversation"]),.pI_x6G_centerCol{transition:none!important;}}
/* ── sidechat（Codex 风格侧边聊天，移植自 better SideChatView） ── */
.wspan-chat{flex:1;display:flex;flex-direction:column;min-height:0;min-width:0;background:var(--dsw-alias-bg-base);}
.wspan-chat-head{display:flex;align-items:center;gap:6px;padding:5px 10px;border-bottom:1px solid var(--dsw-alias-border-l1);font-size:12px;flex:none;min-width:0;}
.wspan-chat-head .wspan-chat-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600;}
.wspan-chat-head .wspan-mini{border:0;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;font-size:11px;padding:2px 6px;border-radius:4px;flex:none;}
.wspan-chat-head .wspan-mini:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-2);}
.wspan-chat-head .wspan-mini:disabled{opacity:.4;cursor:default;}
.wspan-threads{flex:none;max-height:130px;overflow:auto;border-bottom:1px solid var(--dsw-alias-border-l1);}
.wspan-thread-row{display:flex;align-items:flex-start;gap:6px;padding:5px 10px;cursor:pointer;font-size:12px;border-radius:6px;color:var(--dsw-alias-label-secondary);white-space:normal;}
.wspan-thread-row:hover{background:rgba(47,174,118,.12);color:var(--dsw-alias-label-primary);}
.wspan-thread-row.wspan-active{background:rgba(47,174,118,.16);color:var(--dsw-alias-label-primary);font-weight:600;}
.wspan-thread-name{flex:1 1 auto;min-width:0;overflow:visible;white-space:pre-wrap;word-break:break-word;color:#31b37c;}
.wspan-thread-row .wspan-thread-del{border:0;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;font-size:11px;padding:0 2px;flex:none;opacity:.7;}
.wspan-thread-row .wspan-thread-del:hover{color:var(--dsw-alias-state-error-primary);}
.wspan-chat-scroll{flex:1;overflow-y:auto;padding:10px 12px;display:flex;flex-direction:column;gap:8px;min-width:0;}
.wspan-chat-hero{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;color:var(--dsw-alias-label-secondary);font-size:12px;padding:20px;text-align:center;}
.wspan-chat-hero .wspan-chat-composer{width:100%;max-width:520px;}
.wspan-chat-hero-title{font-size:13px;line-height:1.5;max-width:420px;}
.wspan-chat-hero button.wspan-mini{font-size:12px;padding:6px 14px;background:var(--dsw-alias-brand-primary);color:#fff;border-radius:999px;}
.wspan-sc-user{align-self:flex-end;max-width:88%;min-width:0;background:var(--dsw-specific-bubble,var(--dsw-alias-bg-layer-2));border-radius:12px 12px 2px 12px;padding:6px 10px;font-size:13px;line-height:1.5;color:var(--dsw-alias-label-primary);white-space:pre-wrap;word-break:break-word;overflow-wrap:anywhere;}
.wspan-sc-assistant{align-self:stretch;min-width:0;font-size:13px;line-height:1.6;color:var(--dsw-alias-label-primary);word-break:break-word;overflow-wrap:anywhere;}
.wspan-sc-assistant .wspan-md{padding:0;overflow:visible;flex:initial;min-width:0;max-width:100%;}
.wspan-sc-row{font-size:12px;color:var(--dsw-alias-label-secondary);min-width:0;}
.wspan-sc-row summary{list-style:none;cursor:pointer;display:flex;align-items:center;gap:4px;flex-wrap:wrap;padding:2px 0;}
.wspan-sc-row summary::-webkit-details-marker{display:none;}
.wspan-sc-che{color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary));font-size:10px;flex:none;transition:transform .12s;}
.wspan-sc-row[open] .wspan-sc-che{transform:rotate(90deg);}
.wspan-sc-lbl{color:var(--dsw-alias-label-secondary);font-weight:600;}
.wspan-sc-mono{font-family:ui-monospace,Consolas,'SFMono-Regular',monospace;}
.wspan-sc-meta{color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary));overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;min-width:0;font-family:ui-monospace,Consolas,'SFMono-Regular',monospace;font-size:11px;}
.wspan-sc-code{white-space:pre-wrap;word-break:break-word;font-size:11.5px;color:var(--dsw-alias-label-secondary);max-height:220px;overflow:auto;background:var(--dsw-alias-bg-layer-2);border-radius:4px;padding:6px 8px;margin-top:4px;font-family:ui-monospace,Consolas,'SFMono-Regular',monospace;}
.wspan-sc-body{margin-top:2px;border-left:1px solid var(--dsw-alias-border-l1);padding-left:10px;}
.wspan-sc-prose{font-size:12px;color:var(--dsw-alias-label-secondary);white-space:pre-wrap;word-break:break-word;max-height:240px;overflow:auto;}
.wspan-sc-failed .wspan-sc-lbl,.wspan-sc-failed .wspan-sc-meta{color:var(--dsw-alias-state-error-primary);}
.wspan-sc-shimmer{background:linear-gradient(90deg,var(--dsw-alias-label-secondary) 35%,var(--dsw-alias-label-primary) 50%,var(--dsw-alias-label-secondary) 65%);background-size:200% 100%;-webkit-background-clip:text;background-clip:text;color:transparent;animation:wspanSweep 2.6s linear infinite;}
@keyframes wspanSweep{from{background-position:200% 0}to{background-position:-200% 0}}
.wspan-chat-hint{font-size:11px;color:var(--dsw-alias-label-secondary);padding:2px 12px;}
.wspan-chat-err{font-size:11px;color:var(--dsw-alias-state-error-primary);padding:2px 12px;}
.wspan-chat-composer{flex:none;display:flex;flex-direction:column;gap:4px;margin:8px;padding:8px;border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-layer-1);}
.wspan-chat-composer textarea{border:0;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12.5px;line-height:1.5;resize:none;max-height:132px;outline:none;padding:0;width:100%;}
.wspan-chat-composer-bar{display:flex;align-items:center;gap:8px;}
.wspan-chat-composer-meta{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-secondary);font-size:11px;}
.wspan-chat-send{flex:none;border:0;border-radius:50%;width:26px;height:26px;background:var(--dsw-alias-brand-primary);color:#fff;cursor:pointer;font-size:12px;line-height:26px;text-align:center;}
.wspan-chat-send:hover{opacity:.88;}
.wspan-chat-send:disabled{opacity:.35;cursor:default;}
@media (prefers-reduced-motion:reduce){.wspan-sc-shimmer{animation:none;color:var(--dsw-alias-label-secondary);}}`

function apply(ctx) {
    const slots = ctx.get('slots')
    if (slots === undefined) return
    insertCss(CSS)
    const e = React.createElement
    let panelOpenFile = null
    const MIN_FOLDER = 160
    const MIN_DETAIL = 280
    const LEFT_MARGIN = 72
    const DIV_W = 6
    const DEFAULT_OPEN_W = 640
    const DEFAULT_FOLDER = 280
    const MIN_GIT = 120
    const MIN_TOP = 80
    const SS_MIN = 560

    const LS_KEY = 'dsh-workspace-sidebar:layout'

    function loadSavedLayout() {
      try {
        const raw = localStorage.getItem(LS_KEY)
        if (!raw) return null
        const s = JSON.parse(raw)
        if (!s || typeof s !== 'object') return null
        const maxPanel = Math.max(MIN_FOLDER, (window.innerWidth || 0) - LEFT_MARGIN)
        const openW = (typeof s.openW === 'number' && Number.isFinite(s.openW)) ? Math.min(maxPanel, s.openW) : DEFAULT_OPEN_W
        const folderW = (typeof s.folderW === 'number' && Number.isFinite(s.folderW)) ? Math.max(MIN_FOLDER, Math.min(maxPanel, s.folderW)) : DEFAULT_FOLDER
        return { openW: openW, folderW: folderW, collapsed: s.collapsed === true }
      } catch (e) { return null }
    }

    function relativeTime(iso) {
      const then = Date.parse(iso)
      if (Number.isNaN(then)) return iso
      const seconds = Math.floor((Date.now() - then) / 1000)
      if (seconds < 60) return '刚刚'
      if (seconds < 3600) return Math.floor(seconds / 60) + ' 分钟前'
      if (seconds < 86400) return Math.floor(seconds / 3600) + ' 小时前'
      if (seconds < 172800) return '昨天'
      const date = new Date(then)
      const pad = function (v) { return ('0' + v).slice(-2) }
      return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate())
    }

    function refNames(refs) {
      const out = []
      String(refs || '').split(',').forEach(function (raw) {
        const r = raw.trim()
        if (r === '') return
        const name = r.indexOf(' -> ') !== -1 ? r.slice(r.indexOf(' -> ') + 4) : (r.indexOf('tag: ') === 0 ? r.slice(5) : r)
        if (out.indexOf(name) === -1) out.push(name)
      })
      return out
    }

    function basename(p) {
      if (!p) return ''
      const s = String(p).replace(/[\\/]+$/, '')
      return s.split(/[\\/]/).pop() || p
    }

    function parentOf(p) {
      const s = String(p).replace(/[\\/]+$/, '')
      const idx = Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/'))
      return idx > 0 ? s.slice(0, idx) : s
    }

    function relativeTo(cwd, path) {
      if (!cwd || !path) return path || ''
      const base = String(cwd).replace(/[\\/]+$/, '')
      const norm = function (v) { return String(v).replace(/\\/g, '/') }
      const nBase = norm(base)
      const nPath = norm(path)
      if (nPath === nBase) return '.'
      if (nPath.toLowerCase().indexOf(nBase.toLowerCase() + '/') === 0) return nPath.slice(nBase.length + 1)
      return path
    }

    let mdDir = ''

    function resolveImgSrc(src, dir) {
      if (/^(https?:|data:|blob:|\/\/)/i.test(src)) return src
      let p = src
      if (dir && !/^([a-zA-Z]:[\\/]|[\\/])/.test(p)) {
        p = dir.replace(/[\\/]+$/, '') + '/' + p
      }
      return '/wspan/file?path=' + encodeURIComponent(p)
    }

    function sameEntries(a, b) {
      if (a.length !== b.length) return false
      for (let i = 0; i < a.length; i++) {
        if (a[i].name !== b[i].name || a[i].type !== b[i].type) return false
      }
      return true
    }

    function sameChanges(a, b) {
      if (a.length !== b.length) return false
      for (let i = 0; i < a.length; i++) {
        if (a[i].path !== b[i].path || a[i].status !== b[i].status || a[i].xy !== b[i].xy) return false
      }
      return true
    }

    function isStagedCh(ch) {
      const x = ch.xy ? ch.xy[0] : ' '
      return x !== ' ' && x !== '?'
    }

    function isUnstagedCh(ch) {
      if (ch.xy === undefined) return true
      if (ch.xy === '??') return true
      const y = ch.xy[1]
      return y !== ' ' && y !== '?'
    }

    function sameGitEntries(a, b) {
      if (a.length !== b.length) return false
      for (let i = 0; i < a.length; i++) {
        if (a[i].hash !== b[i].hash || a[i].subject !== b[i].subject) return false
      }
      return true
    }

    function fileStatusClass(st) {
      if (st === 'A') return 'U'
      if (st === 'D') return 'D'
      return 'M'
    }

    function CodeView(props) {
      const text = String(props.text || '').replace(/\r\n/g, '\n')
      const lines = text.split('\n')
      const kids = []
      for (let i = 0; i < lines.length; i++) {
        const toks = highlightLine(lines[i]).map(function (t, j) {
          return t.c ? e('span', { key: j, className: 'wspan-tok-' + t.c }, t.t) : t.t
        })
        kids.push(e('div', { key: i, className: 'wspan-code-line' },
          e('span', { className: 'wspan-ln' }, String(i + 1)),
          e('span', { className: 'wspan-code-text' }, toks)))
      }
      return e('div', { className: 'wspan-code' }, kids)
    }

    const MAX_DIFF_ROWS = 500

    function displayPath(p) {
      if (p === '/dev/null') return p
      if (p.indexOf('a/') === 0 || p.indexOf('b/') === 0) return p.slice(2)
      return p
    }

    // 统一 diff 文本 → files → hunks → lines 树（纯函数，窄/宽两个视图共用）。
    function parseUnifiedDiff(text) {
      const files = []
      let current = null
      let inHunk = false
      let hunk = null
      let oldNum = 0
      let newNum = 0
      function flushHunk() {
        if (current !== null && hunk !== null) current.hunks.push(hunk)
        hunk = null
        inHunk = false
      }
      const lines = String(text || '').replace(/\r\n/g, '\n').split('\n')
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]
        if (line.indexOf('diff --git ') === 0) {
          flushHunk()
          current = { oldPath: '', newPath: '', binary: false, hunks: [] }
          files.push(current)
          continue
        }
        if (current === null) continue
        if (line.indexOf('Binary files ') === 0 || line === 'GIT binary patch') {
          flushHunk()
          current.binary = true
          continue
        }
        if (line.indexOf('--- ') === 0) { flushHunk(); current.oldPath = line.slice(4); continue }
        if (line.indexOf('+++ ') === 0) { current.newPath = line.slice(4); continue }
        const hm = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(line)
        if (hm) {
          flushHunk()
          hunk = { oldStart: parseInt(hm[1], 10), newStart: parseInt(hm[2], 10), header: (hm[3] || '').trim(), lines: [] }
          oldNum = parseInt(hm[1], 10)
          newNum = parseInt(hm[2], 10)
          inHunk = true
          continue
        }
        if (!inHunk || hunk === null) continue
        const marker = line[0]
        if (marker === '\\') {
          hunk.lines.push({ kind: 'meta', text: line.slice(1), oldNum: null, newNum: null })
        } else if (marker === ' ') {
          hunk.lines.push({ kind: 'ctx', text: line.slice(1), oldNum: oldNum, newNum: newNum })
          oldNum++
          newNum++
        } else if (marker === '-') {
          hunk.lines.push({ kind: 'del', text: line.slice(1), oldNum: oldNum, newNum: null })
          oldNum++
        } else if (marker === '+') {
          hunk.lines.push({ kind: 'add', text: line.slice(1), oldNum: null, newNum: newNum })
          newNum++
        } else {
          flushHunk()
        }
      }
      flushHunk()
      return files
    }

    function fileTag(file) {
      if (file.binary) return '二进制'
      if (file.oldPath === '/dev/null') return '新增'
      if (file.newPath === '/dev/null') return '删除'
      if (displayPath(file.oldPath) !== displayPath(file.newPath)) return '重命名'
      return null
    }

    function flattenDiff(files) {
      const rows = []
      for (let fi = 0; fi < files.length; fi++) {
        const file = files[fi]
        rows.push({ key: 'f' + fi, type: 'path', file: file })
        if (file.binary) continue
        for (let hi = 0; hi < file.hunks.length; hi++) {
          const hunk = file.hunks[hi]
          rows.push({ key: 'f' + fi + 'h' + hi, type: 'hunk', file: file, hunk: hunk })
          for (let li = 0; li < hunk.lines.length; li++) {
            rows.push({ key: 'f' + fi + 'h' + hi + 'l' + li, type: 'line', file: file, hunk: hunk, line: hunk.lines[li] })
          }
        }
      }
      return rows
    }

    function capSlice(rows, expanded) {
      const hidden = rows.length - MAX_DIFF_ROWS
      if (hidden <= 0 || expanded) return { head: rows, tail: [], hidden: hidden }
      const headN = Math.ceil(MAX_DIFF_ROWS / 2)
      return { head: rows.slice(0, headN), tail: rows.slice(rows.length - (MAX_DIFF_ROWS - headN)), hidden: hidden }
    }

    function renderFileHead(file, key) {
      const to = displayPath(file.newPath)
      const from = displayPath(file.oldPath)
      const tag = fileTag(file)
      const renamed = from !== to && from !== '/dev/null' && to !== '/dev/null'
      return e('div', { key: key, className: 'wspan-df-file' },
        e('span', { className: 'wspan-df-path' }, to === '/dev/null' ? from : to),
        renamed ? e('span', { className: 'wspan-df-old' }, '← ' + from) : null,
        tag ? e('span', { className: 'wspan-df-tag' }, tag) : null)
    }

    function renderHunkHead(hunk, key) {
      let oldCount = 0
      let newCount = 0
      for (let i = 0; i < hunk.lines.length; i++) {
        if (hunk.lines[i].oldNum !== null) oldCount++
        if (hunk.lines[i].newNum !== null) newCount++
      }
      const label = '@@ -' + hunk.oldStart + ',' + oldCount + ' +' + hunk.newStart + ',' + newCount + ' @@' + (hunk.header ? ' ' + hunk.header : '')
      return e('div', { key: key, className: 'wspan-df-hunk' }, label)
    }

    function renderExpand(slice, expanded, setExpanded) {
      if (slice.hidden <= 0) return null
      return e('button', { className: 'wspan-df-expand', onClick: function () { setExpanded(!expanded) } }, expanded ? '收起' : '展开 ' + slice.hidden + ' 行')
    }

    // 窄视图：unified，单列文本 + 左右两个行号列。
    function DiffView(props) {
      const expandedState = React.useState(false)
      const expanded = expandedState[0]
      const setExpanded = expandedState[1]
      const slice = capSlice(flattenDiff(parseUnifiedDiff(props.diffText)), expanded)
      const renderRow = function (row) {
        if (row.type === 'path') return renderFileHead(row.file, row.key)
        if (row.type === 'hunk') return renderHunkHead(row.hunk, row.key)
        const line = row.line
        if (line.kind === 'meta') return e('div', { key: row.key, className: 'wspan-df-meta' }, line.text)
        const cls = 'wspan-df-line' + (line.kind === 'del' ? ' wspan-df-del' : line.kind === 'add' ? ' wspan-df-add' : '')
        return e('div', { key: row.key, className: cls },
          e('span', { className: 'wspan-df-num' }, line.oldNum !== null ? String(line.oldNum) : ''),
          e('span', { className: 'wspan-df-num' }, line.newNum !== null ? String(line.newNum) : ''),
          e('span', { className: 'wspan-df-text' }, line.text))
      }
      return e('div', { className: 'wspan-diff' },
        slice.head.map(renderRow),
        renderExpand(slice, expanded, setExpanded),
        slice.tail.map(renderRow),
        props.truncated ? e('div', { className: 'wspan-df-meta' }, '（输出过长，已被截断）') : null)
    }

    // 宽视图：真·左右分栏（左=旧 右=新），file/hunk 头通栏显示。
    function SideBySideDiffView(props) {
      const expandedState = React.useState(false)
      const expanded = expandedState[0]
      const setExpanded = expandedState[1]
      const slice = capSlice(flattenDiff(parseUnifiedDiff(props.diffText)), expanded)
      const renderRow = function (row) {
        if (row.type === 'path') return renderFileHead(row.file, row.key)
        if (row.type === 'hunk') return renderHunkHead(row.hunk, row.key)
        const line = row.line
        if (line.kind === 'meta') return e('div', { key: row.key, className: 'wspan-df-meta' }, line.text)
        const isDel = line.kind === 'del'
        const isAdd = line.kind === 'add'
        const leftCls = 'ss-left' + (isDel ? ' ss-del' : (isAdd ? ' ss-empty' : ''))
        const rightCls = 'ss-right' + (isAdd ? ' ss-add' : (isDel ? ' ss-empty' : ''))
        return e('div', { key: row.key, className: 'ss-row' },
          e('div', { className: leftCls },
            e('span', { className: 'ss-ln' }, line.oldNum !== null ? String(line.oldNum) : ''),
            e('span', { className: 'ss-text' }, isAdd ? '' : line.text)),
          e('div', { className: rightCls },
            e('span', { className: 'ss-ln' }, line.newNum !== null ? String(line.newNum) : ''),
            e('span', { className: 'ss-text' }, isDel ? '' : line.text)))
      }
      return e('div', { className: 'wspan-ss' },
        e('div', { className: 'ss-head' },
          e('div', { className: 'ss-left' }, '旧'),
          e('div', { className: 'ss-right' }, '新')),
        slice.head.map(renderRow),
        renderExpand(slice, expanded, setExpanded),
        slice.tail.map(renderRow),
        props.truncated ? e('div', { className: 'wspan-df-meta' }, '（输出过长，已被截断）') : null)
    }

    function strip(m, n) { return m.slice(n, m.length - n) }

    // Markdown 链接/图片 href 消毒：只放行 http/https/mailto、锚点、斜线开头与相对路径；
    // javascript:/data: 等危险协议返回 null（调用方改渲染为纯文本）。
    function sanitizeMdHref(href) {
      const h = String(href || '').trim()
      if (h === '' || h.charAt(0) === '#' || h.charAt(0) === '/') return h
      if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(h)) {
        return /^(https?:|mailto:)/i.test(h) ? h : null
      }
      return h
    }

    function renderInline(text) {
      const re = /(!\[([^\]]*)\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\))|(\*\*[^*\n]+\*\*|__[^_\n]+__)|(\*[^*\n]+\*|_[^_\n]+_)|(`[^`\n]+`)|(~~[^~\n]+~~)|(\[([^\]]+)\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\))/g
      const out = []
      let last = 0
      let m
      while ((m = re.exec(text)) !== null) {
        if (m.index > last) out.push(text.slice(last, m.index))
        if (m[1] !== undefined) out.push(e('img', { key: out.length, src: resolveImgSrc(m[3], mdDir), alt: m[2] }))
        else if (m[4] !== undefined) out.push(e('strong', { key: out.length }, renderInline(strip(m[4], 2))))
        else if (m[5] !== undefined) out.push(e('em', { key: out.length }, renderInline(strip(m[5], 1))))
        else if (m[6] !== undefined) out.push(e('code', { key: out.length }, strip(m[6], 1)))
        else if (m[7] !== undefined) out.push(e('del', { key: out.length }, strip(m[7], 2)))
        else if (m[8] !== undefined) {
          const safe = sanitizeMdHref(m[10])
          out.push(safe === null
            ? e('span', { key: out.length }, renderInline(m[9]))
            : e('a', { key: out.length, href: safe, target: '_blank', rel: 'noopener noreferrer' }, renderInline(m[9])))
        }
        last = m.index + m[0].length
      }
      if (last < text.length) out.push(text.slice(last))
      return out
    }

    function isHr(line) {
      return /^\s*([-*_])(\s*\1){2,}\s*$/.test(line)
    }

    function isBlockStart(line) {
      return /^#{1,6}\s/.test(line) || /^>\s?/.test(line) || /^\s*[-*+]\s+/.test(line) || /^\s*\d+\.\s+/.test(line) || /^\s*(```|~~~)/.test(line) || isHr(line)
    }

    function isTableSep(line) {
      const t = line.trim()
      if (t.indexOf('|') === -1 || t.indexOf('-') === -1) return false
      return t.replace(/[|\-:\s]/g, '') === ''
    }

    function splitTableRow(line) {
      const cells = line.split('|')
      if (cells.length && cells[0].trim() === '') cells.shift()
      if (cells.length && cells[cells.length - 1].trim() === '') cells.pop()
      return cells.map(function (c) { return c.trim() })
    }

    function parseBlocks(text) {
      const lines = text.split('\n')
      const blocks = []
      let i = 0
      while (i < lines.length) {
        const line = lines[i]
        if (line.trim() === '') { i++; continue }
        if (/^\s*(```|~~~)/.test(line)) {
          const fence = /^\s*(```|~~~)/.exec(line)[1]
          const lang = line.trim().slice(3).trim()
          i++
          const code = []
          while (i < lines.length && lines[i].trim().indexOf(fence) !== 0) { code.push(lines[i]); i++ }
          if (i < lines.length) i++
          blocks.push({ type: 'code', text: code.join('\n') })
          continue
        }
        if (/^#{1,6}\s/.test(line)) {
          const m = /^(#{1,6})\s+(.*)$/.exec(line)
          blocks.push({ type: 'heading', level: m[1].length, text: m[2] })
          i++
          continue
        }
        if (/^>\s?/.test(line)) {
          const q = []
          while (i < lines.length && /^>\s?/.test(lines[i])) { q.push(lines[i].replace(/^>\s?/, '')); i++ }
          blocks.push({ type: 'quote', text: q.join(' ') })
          continue
        }
        if (/^\s*[-*+]\s+/.test(line)) {
          const items = []
          while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
            const content = lines[i].replace(/^\s*[-*+]\s+/, '')
            const task = /^\[([ xX])\]\s+(.*)$/.exec(content)
            if (task) items.push({ task: true, checked: task[1].toLowerCase() === 'x', text: task[2] })
            else items.push({ task: false, text: content })
            i++
          }
          blocks.push({ type: 'ul', items: items })
          continue
        }
        if (/^\s*\d+\.\s+/.test(line)) {
          const items = []
          while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) { items.push(lines[i].replace(/^\s*\d+\.\s+/, '')); i++ }
          blocks.push({ type: 'ol', items: items })
          continue
        }
        if (isHr(line)) { blocks.push({ type: 'hr' }); i++; continue }
        if (line.indexOf('|') !== -1 && i + 1 < lines.length && isTableSep(lines[i + 1])) {
          const header = splitTableRow(line)
          const rows = []
          i += 2
          while (i < lines.length && lines[i].indexOf('|') !== -1 && lines[i].trim() !== '') {
            rows.push(splitTableRow(lines[i]))
            i++
          }
          blocks.push({ type: 'table', header: header, rows: rows })
          continue
        }
        const para = []
        while (i < lines.length && lines[i].trim() !== '' && !isBlockStart(lines[i])) { para.push(lines[i]); i++ }
        blocks.push({ type: 'para', text: para.join(' ') })
      }
      return blocks
    }

    function renderBlock(block, i) {
      if (block.type === 'heading') return e('h' + block.level, { key: i }, renderInline(block.text))
      if (block.type === 'para') return e('p', { key: i }, renderInline(block.text))
      if (block.type === 'code') return e('pre', { key: i }, e('code', null, block.text))
      if (block.type === 'quote') return e('blockquote', { key: i }, renderInline(block.text))
      if (block.type === 'ul') return e('ul', { key: i }, block.items.map(function (it, j) {
        if (it.task) return e('li', { key: j, className: 'wspan-md-task' }, e('input', { type: 'checkbox', defaultChecked: it.checked, disabled: true }), e('span', null, renderInline(it.text)))
        return e('li', { key: j }, renderInline(it.text))
      }))
      if (block.type === 'ol') return e('ol', { key: i }, block.items.map(function (it, j) { return e('li', { key: j }, renderInline(it)) }))
      if (block.type === 'table') {
        const thead = e('thead', { key: 'th' }, e('tr', null, block.header.map(function (h, j) { return e('th', { key: j }, renderInline(h)) })))
        const tbody = e('tbody', { key: 'tb' }, block.rows.map(function (row, ri) {
          return e('tr', { key: ri }, row.map(function (cell, ci) { return e('td', { key: ci }, renderInline(cell)) }))
        }))
        return e('table', { key: i }, thead, tbody)
      }
      if (block.type === 'hr') return e('hr', { key: i })
      return null
    }

    function MarkdownView(props) {
      const text = String(props.text || '').replace(/\r\n/g, '\n')
      mdDir = props.dir || ''
      const blocks = parseBlocks(text)
      return e('div', { className: 'wspan-md' }, blocks.map(renderBlock))
    }

    // 把 HTML 里相对 src/href 重写到 /wspan/file 路由，让 iframe 能加载同目录资源。
    function rewriteHtmlUrls(html, dir) {
      if (!dir) return html
      const base = dir.replace(/[\\/]+$/, '')
      return html.replace(/(\b(?:src|href|poster)\s*=\s*["'])([^"']*)(["'])/gi, function (m, pre, url, post) {
        if (/^(?:[a-zA-Z][a-zA-Z0-9+.-]*:|#|\/\/|\/)/.test(url) || url.trim() === '') return m
        return pre + '/wspan/file?path=' + encodeURIComponent(base + '/' + url) + post
      })
    }

    function HtmlView(props) {
      const unsfState = React.useState(false)
      const unsafe = unsfState[0]
      const setUnsafe = unsfState[1]
      const html = rewriteHtmlUrls(String(props.text || '').replace(/\r\n/g, '\n'), props.dir)
      return e('div', { className: 'wspan-html' },
        e('div', { className: 'wspan-sb' + (unsafe ? ' wspan-sb-off' : '') },
          e('span', { className: 'wspan-sb-dot' }),
          e('span', { className: 'wspan-sb-text' }, unsafe ? '沙箱已临时关闭（页面拥有完整权限）' : '沙箱开启（脚本受限）'),
          unsafe
            ? e('button', { className: 'wspan-sb-btn', title: '恢复受控沙箱', onClick: function () { setUnsafe(false) } }, '恢复沙箱')
            : e('button', { className: 'wspan-sb-btn', title: '临时解除沙箱：允许页面访问本地资源/存储，关闭本文件预览后自动恢复', onClick: function () { setUnsafe(true) } }, '临时解锁')),
        e('iframe', { sandbox: unsafe ? undefined : 'allow-scripts', srcDoc: html, title: 'HTML 预览' }))
    }

    function TreeNode(props) {
      const node = props.node
      const isDir = node.type === 'directory'
      const open = !!props.expanded[node.path]
      const st = props.nodes[node.path]
      const fa = props.fa
      const pad = 8 + props.depth * 12
      const row = e('div', {
        className: 'wspan-row' + (isDir ? ' wspan-row-dir' : ' wspan-row-file'),
        style: { paddingLeft: pad + 'px' },
        onClick: function () { return isDir ? props.onToggle(node) : props.onOpen(node) },
      },
        e('span', { className: 'wspan-arrow' }, isDir ? (open ? '▾' : '▸') : ''),
        e('span', { className: 'wspan-ico' }, isDir ? '🗀' : '🗎'),
        e('span', { className: 'wspan-name' }, node.name),
        !isDir ? e('button', { className: 'wspan-at', title: '@文件', onClick: function (ev) { ev.stopPropagation(); fa.referenceFile(node.path) } }, '@') : null,
        !isDir ? e('button', { className: 'wspan-more', onClick: function (ev) { ev.stopPropagation(); fa.toggleMenu(node, ev) } }, '⋯') : null)
      const kids = []
      // 「⋯」菜单在 Panel 根渲染为悬浮下拉（wspan-popmenu），不占树内布局。
      if (!isDir && fa.renamePath === node.path) {
        kids.push(e('div', { className: 'wspan-filemenu', style: { paddingLeft: (pad + 16) + 'px' } },
          e('input', { className: 'wspan-rename-input', value: fa.renameVal, autoFocus: true, onChange: function (ev) { fa.setRenameVal(ev.target.value) }, onKeyDown: function (ev) { if (ev.key === 'Enter') fa.commitRename(); else if (ev.key === 'Escape') fa.cancelRename() } }),
          e('button', { className: 'wspan-menu-btn', onClick: function () { fa.commitRename() } }, '确定'),
          e('button', { className: 'wspan-menu-btn', onClick: function () { fa.cancelRename() } }, '取消')))
      }
      if (!isDir && fa.deletePath === node.path) {
        kids.push(e('div', { className: 'wspan-filemenu', style: { paddingLeft: (pad + 16) + 'px' } },
          e('span', { className: 'wspan-confirm-text' }, '确认删除？'),
          e('button', { className: 'wspan-menu-btn wspan-danger', onClick: function () { fa.confirmDelete() } }, '删除'),
          e('button', { className: 'wspan-menu-btn', onClick: function () { fa.cancelDelete() } }, '取消')))
      }
      if (isDir && open) {
        if (st && st.error) kids.push(e('div', { className: 'wspan-note', style: { paddingLeft: (pad + 16) + 'px' } }, st.error))
        else if (st && st.loading) kids.push(e('div', { className: 'wspan-note', style: { paddingLeft: (pad + 16) + 'px' } }, '加载中…'))
        else if (st && st.loaded) {
          if (st.entries.length === 0) kids.push(e('div', { className: 'wspan-note', style: { paddingLeft: (pad + 16) + 'px' } }, '（空）'))
          else st.entries.forEach(function (child) {
            kids.push(e(TreeNode, { key: child.path, node: child, depth: props.depth + 1, expanded: props.expanded, nodes: props.nodes, onToggle: props.onToggle, onOpen: props.onOpen, fa: props.fa }))
          })
        }
      }
      return e('div', null, row, kids)
    }

    class ErrorBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { error: null }
      }
      static getDerivedStateFromError(error) {
        return { error: error }
      }
      componentDidCatch(error, info) {
        console.error('[dsh-workspace-sidebar] render error:', error, info)
      }
      render() {
        if (this.state.error !== null) {
          const msg = (this.state.error && this.state.error.message) ? this.state.error.message : String(this.state.error)
          return e('div', { className: 'wspan-note wspan-err' }, '面板渲染出错：' + msg)
        }
        return this.props.children
      }
    }

    // ─────────────── sidechat 视图（Codex 风格侧边聊天；主对话进行中也可旁开并行线程） ───────────────
    // 解出 history 响应的 {events,hasMore} 根：兼容 {rpcId,result:{...}} 与直接 {ok,value} 两种包装。
    function historyRoot(resp) {
      if (!resp || typeof resp !== 'object') return undefined
      const inner = resp.result && typeof resp.result === 'object' ? resp.result : resp
      const value = inner.ok === true && inner.value ? inner.value : inner
      return value && Array.isArray(value.events) ? value : undefined
    }

    function sideChannelHistoryFetch(childId, beforeSeq, maxMessages) {
      const connection = ctx.get('connection')
      if (!connection || !connection.api || !connection.api.sessions || typeof connection.api.sessions.history !== 'function') {
        return Promise.reject(new Error('connection 服务不可用'))
      }
      const payload = { sessionId: childId }
      if (beforeSeq !== undefined) payload.beforeSeq = beforeSeq
      if (maxMessages !== undefined) payload.maxMessages = maxMessages
      return connection.api.sessions.history(payload).then(function (resp) {
        const root = historyRoot(resp)
        if (root) return { events: root.events, hasMore: root.hasMore === true }
        if (typeof console !== 'undefined') {
          const s = JSON.stringify(resp)
          console.error('[wspan] history 响应形状异常:', s === undefined ? String(resp) : s.slice(0, 600))
        }
        return { events: [], hasMore: false }
      })
    }

    function SideChatView(props) {
      const useSessions = props.useSessions
      const parentSessionId = useSessions ? useSessions(function (s) { return s.current }) : undefined

      const listState = React.useState([])
      const list = listState[0]
      const setList = listState[1]
      function refreshList() {
        apiCall('sidechat.list', { sessionId: parentSessionId }).then(function (v) {
          if (v && v.ok === false) return
          setList(Array.isArray(v.threads) ? v.threads : [])
        }).catch(function () {})
      }

      const threadIdState = React.useState(undefined)
      const threadId = threadIdState[0]
      const setThreadId = threadIdState[1]
      const rowsState = React.useState([])
      const rows = rowsState[0]
      const setRows = rowsState[1]
      const textState = React.useState('')
      const text = textState[0]
      const setText = textState[1]
      const busyState = React.useState(null)
      const busy = busyState[0]
      const setBusy = busyState[1]
      const errorState = React.useState(null)
      const error = errorState[0]
      const setError = errorState[1]
      const savedState = React.useState(false)
      const saved = savedState[0]
      const setSaved = savedState[1]
      const infoState = React.useState(null)
      const info = infoState[0]
      const setInfo = infoState[1]
      const cacheRef = React.useRef({ seedBoundary: null, entries: [] })
      const scrollRef = React.useRef(null)
      const scrollPendingRef = React.useRef(false)
      const userScrolledRef = React.useRef(false)
      const startedRef = React.useRef(false)

      // 会话切换（useSessions.current 变化）时刷新线程清单并清空当前视图；
      // 首次挂载 parentSessionId 就绪后同样走这里。
      const lastParentRef = React.useRef(undefined)
      React.useEffect(function () {
        if (lastParentRef.current === parentSessionId) return
        lastParentRef.current = parentSessionId
        resetCache()
        setThreadId(undefined)
        refreshList()
      }, [parentSessionId])

      const running = React.useMemo(function () {
        if (!threadId || !info) return false
        return info.live === true && info.status === 'running'
      }, [threadId, info])

      const threadTitle = React.useMemo(function () {
        if (!threadId) return ''
        for (const t of list) {
          if (t.id !== threadId) continue
          const label = typeof t.label === 'string' ? t.label : ''
          return label.indexOf('Side: ') === 0 ? label.slice('Side: '.length) : label
        }
        return ''
      }, [list, threadId])

      // 事件缓存与轮询（仅可见且有选中线程时；running 时 2s 一轮）。
      React.useEffect(function () {
        if (!threadId) return undefined
        let cancelled = false
        function tick() {
          const cache = cacheRef.current
          let p
          if (cache.seedBoundary === null) {
            p = collectOwnEvents(function (beforeSeq) { return sideChannelHistoryFetch(threadId, beforeSeq, 200) }, 40)
              .then(function (res) {
                cacheRef.current = { seedBoundary: res.seedBoundary, entries: res.entries }
                setRows(transcriptRows(res.entries, res.seedBoundary))
              })
          } else {
            p = sideChannelHistoryFetch(threadId, undefined, 8).then(function (page) {
              const merged = mergeBySeqEntries(cache.entries, page.events)
              cache.entries = merged
              setRows(transcriptRows(merged, cache.seedBoundary))
            })
          }
          return p.catch(function (e) { if (!cancelled && e && e.message && e.message.indexOf('可用') !== -1) setError(e.message) })
        }
        tick()
        apiCall('sidechat.info', { childId: threadId }).then(function (v) {
          if (!cancelled) setInfo(v && v.ok === false ? null : v)
        })
        let timer
        if (running) timer = setInterval(function () {
          tick()
          apiCall('sidechat.info', { childId: threadId }).then(function (v) { if (!cancelled) setInfo(v && v.ok === false ? null : v) })
        }, 2000)
        return function () { cancelled = true; if (timer) clearInterval(timer) }
      }, [threadId, running, parentSessionId])

      // 自动滚动：切换线程强制到底；平时「用户没主动上滚」就持续贴底跟随
      // （流式增长同行使 rows.length 不变，靠引用变化触发；主动上滚后不再抢占）。
      React.useEffect(function () {
        const el = scrollRef.current
        if (!el) return
        if (scrollPendingRef.current) {
          el.scrollTop = el.scrollHeight
          if (rows.length > 0) scrollPendingRef.current = false
          return
        }
        if (!userScrolledRef.current) el.scrollTop = el.scrollHeight
      }, [rows, threadId])
      function handleScroll() {
        const el = scrollRef.current
        if (!el) return
        const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 24
        userScrolledRef.current = !atBottom
      }

      function resetCache() {
        cacheRef.current = { seedBoundary: null, entries: [] }
        setRows([])
        setError(null)
        setSaved(false)
        setInfo(null)
        scrollPendingRef.current = true
      }

      function openThread(id) {
        if (busy !== null) return
        if (id === threadId) return
        resetCache()
        setThreadId(id)
      }

      function closeThread(id) {
        if (id === threadId) { resetCache(); setThreadId(undefined) }
        apiCall('sidechat.dispose', { childId: id }).then(function () { refreshList() }).catch(function () { refreshList() })
      }

      function startThread() {
        if (busy !== null || !parentSessionId) return
        setBusy('starting')
        setError(null)
        apiCall('sidechat.start', { sessionId: parentSessionId }).then(function (v) {
          if (v && v.ok === false) { setError(v.error); return }
          resetCache()
          setThreadId(v.childId)
          refreshList()
        }).finally(function () { setBusy(null) })
      }

      // 空状态直达：输入问题即新建线程并发送（一次 start + question）。
      function heroSubmit() {
        const q = text.trim()
        if (!q || busy !== null || !parentSessionId) return
        setBusy('starting')
        setError(null)
        apiCall('sidechat.start', { sessionId: parentSessionId, question: q }).then(function (v) {
          if (v && v.ok === false) { setError(v.error); return }
          resetCache()
          setText('')
          setThreadId(v.childId)
          refreshList()
        }).finally(function () { setBusy(null) })
      }

      function send() {
        const t = text.trim()
        if (!t || !threadId || busy !== null) return
        setBusy('sending')
        setError(null)
        scrollPendingRef.current = true
        apiCall('sidechat.prompt', { childId: threadId, text: t }).then(function (v) {
          if (v && v.ok === false) { setError(v.error); return }
          setText('')
          setSaved(false)
        }).finally(function () { setBusy(null) })
      }

      function stop() {
        if (!threadId || busy !== null) return
        setBusy('stopping')
        apiCall('sidechat.cancel', { childId: threadId }).finally(function () { setBusy(null) })
      }

      function saveAsSession() {
        if (!threadId || busy !== null) return
        const sessions = ctx.get('sessions')
        if (!sessions || typeof sessions.fork !== 'function') {
          setError('保存为新会话不可用（sessions 服务缺失）')
          return
        }
        setBusy('saving')
        setError(null)
        sessions.fork({ sessionId: threadId, increaseTitle: true }).then(function (newId) {
          const title = threadTitle.trim()
          const binding = sessions.binding ? sessions.binding(newId) : undefined
          const rename = binding && binding.session && typeof binding.session.rename === 'function' ? binding.session.rename.bind(binding.session) : null
          return (rename && title ? rename(title) : Promise.resolve()).then(function () {
            if (sessions.open) sessions.open(newId)
            setSaved(true)
          })
        }).catch(function (err) {
          setError((err && err.message) || '保存失败')
        }).finally(function () { setBusy(null) })
      }

      // 保存资格判定：自有事件里至少一个 turn/end；最后一条是未答复追问。
      const hasTurn = React.useMemo(function () {
        const entries = cacheRef.current.entries
        for (const entry of entries) {
          const ev = entryEvent(entry)
          if (ev && ev.type === 'turn/end') return true
        }
        return false
      }, [rows, threadId])
      const pendingTail = React.useMemo(function () {
        const entries = cacheRef.current.entries
        let lastUser = -1
        let lastEnd = -1
        entries.forEach(function (entry, i) {
          const ev = entryEvent(entry)
          if (!ev) return
          if (ev.type === 'user/message') lastUser = i
          if (ev.type === 'turn/end') lastEnd = i
        })
        return lastUser > lastEnd
      }, [rows, threadId])

      const agentBadge = info ? [info.preset, info.model || info.provider].filter(Boolean).join(' · ') : ''
      const composerDisabled = busy !== null

      return e('div', { className: 'wspan-chat' },
        e('div', { className: 'wspan-chat-head' },
          e('span', { className: 'wspan-chat-title' }, threadId ? (threadTitle || '侧边对话') + (agentBadge ? ' · ' + agentBadge : '') : '侧边对话'),
          e('button', { className: 'wspan-mini', title: '新建侧边对话', disabled: busy !== null, onClick: startThread }, '新建'),
          threadId ? e('button', { className: 'wspan-mini', title: '保存为新会话', disabled: !hasTurn || busy !== null, onClick: saveAsSession }, '保存') : null),
        list.length > 0 ? e('div', { className: 'wspan-threads' },
          list.map(function (t) {
            const shown = (t.label && t.label.indexOf('Side: ') === 0) ? t.label.slice('Side: '.length) : (t.label || '侧边对话')
            return e('div', { key: t.id, className: 'wspan-thread-row' + (t.id === threadId ? ' wspan-active' : ''), onClick: function () { openThread(t.id) } },
              e('span', { className: 'wspan-thread-name', title: t.label }, shown),
              e('button', { className: 'wspan-thread-del', title: '关闭线程（从列表移除）', onClick: function (ev) { ev.stopPropagation(); closeThread(t.id) } }, '✕'))
          })) : null,
        saved ? e('div', { className: 'wspan-chat-hint' }, '已保存为新会话 ✓') : null,
        !hasTurn && !error && rows.length > 0 ? e('div', { className: 'wspan-chat-hint' }, '至少完成一轮对话后才能保存') : null,
        hasTurn && pendingTail ? e('div', { className: 'wspan-chat-hint' }, '最后一条未完成的追问不会包含在新会话中') : null,
        error ? e('div', { className: 'wspan-chat-err' }, error) : null,
        threadId ? e('div', { className: 'wspan-chat-scroll', ref: scrollRef, onScroll: handleScroll },
          rows.length === 0 ? e('div', { className: 'wspan-chat-hint' }, '发送第一条消息开始对话（将继承主会话上下文）') : null,
          rows.map(function (row) {
            return renderSideRow(row)
          })) : null,
        threadId ? e('div', { className: 'wspan-chat-composer' },
          e('textarea', {
            value: text,
            placeholder: busy === 'stopping' ? '正在停止…' : '输入消息（Enter 发送，Shift+Enter 换行）…',
            onChange: function (ev) { setText(ev.target.value) },
            onKeyDown: function (ev) {
              if (ev.key === 'Enter' && !ev.shiftKey && !ev.nativeEvent.isComposing) { ev.preventDefault(); send() }
            }
          }),
          e('div', { className: 'wspan-chat-composer-bar' },
            e('span', { className: 'wspan-chat-composer-meta' }, running ? '正在深入…' : (agentBadge || '续接线程')),
            running ? e('button', { className: 'wspan-chat-send', title: '停止当前回合（保留队列）', disabled: composerDisabled, onClick: stop }, '■')
              : e('button', { className: 'wspan-chat-send', title: '发送', disabled: composerDisabled || !text.trim(), onClick: send }, '➤')))
          : null,
        !threadId ? e('div', { className: 'wspan-chat-hero' },
          e('div', { className: 'wspan-chat-hero-title' }, list.length > 0 ? '点击上方线程切换，或直接开新对话' : '主对话进行中也可旁开并行对话（服务重启后清空）'),
          e('div', { className: 'wspan-chat-composer' },
            e('textarea', {
              value: text,
              placeholder: '输入问题，自动新建侧边对话并发送（Enter 发送，Shift+Enter 换行）…',
              onChange: function (ev) { setText(ev.target.value) },
              onKeyDown: function (ev) {
                if (ev.key === 'Enter' && !ev.shiftKey && !ev.nativeEvent.isComposing) { ev.preventDefault(); heroSubmit() }
              }
            }),
            e('div', { className: 'wspan-chat-composer-bar' },
              e('span', { className: 'wspan-chat-composer-meta' }, busy === 'starting' ? '正在创建线程…' : '首次对话'),
              e('button', { className: 'wspan-chat-send', title: '发送', disabled: busy !== null || !text.trim(), onClick: heroSubmit }, '➤'))),
          e('button', { className: 'wspan-mini', disabled: busy !== null, onClick: startThread }, busy === 'starting' ? '创建中…' : '或：新建空白线程')) : null)
    }

    // 侧边行渲染（用户气泡 / assistant / reasoning / tool / injection）。
    function renderSideRow(row) {
      if (row.kind === 'user') {
        return e('div', { key: row.kind + ':' + row.seq, className: 'wspan-sc-user' }, row.text)
      }
      if (row.kind === 'assistant') {
        return e('div', { key: row.kind + ':' + row.seq, className: 'wspan-sc-assistant' }, e(MarkdownView, { text: row.text }))
      }
      if (row.kind === 'injection') {
        return e('div', { key: row.kind + ':' + row.seq, className: 'wspan-sc-row' },
          e('details', null,
            e('summary', null, e('span', { className: 'wspan-sc-che' }, '▶'), '已继承的上下文'),
            e('div', { className: 'wspan-sc-body' }, e('div', { className: 'wspan-sc-prose' }, row.text))))
      }
      // reasoning / tool
      const streaming = row.executing === true || row.settled === false
      const labelCls = 'wspan-sc-lbl' + (row.kind === 'tool' ? ' wspan-sc-mono' : '')
      const meta = row.kind === 'tool' ? toolArgsSummary(row.args) : ''
      const bodyChildren = []
      if (row.args !== undefined) bodyChildren.push(e('pre', { className: 'wspan-sc-code' }, row.args))
      if (row.resultText) bodyChildren.push(e('pre', { className: 'wspan-sc-code' }, row.resultText))
      if (row.kind === 'reasoning') bodyChildren.push(e('div', { className: 'wspan-sc-prose' }, row.text))
      const label = row.kind === 'tool' ? (row.failed ? '⚠ ' + row.name : row.name) : (streaming ? '思考中' : '思考')
      if (bodyChildren.length === 0) {
        return e('div', { key: row.kind + ':' + row.seq, className: 'wspan-sc-row' + (row.failed ? ' wspan-sc-failed' : '') },
          e('div', { className: 'wspan-sc-rowline' },
            e('span', { className: labelCls + (streaming ? ' wspan-sc-shimmer' : '') }, label),
            meta ? e('span', { className: 'wspan-sc-meta' }, meta) : null))
      }
      return e('div', { key: row.kind + ':' + row.seq, className: 'wspan-sc-row' + (row.failed ? ' wspan-sc-failed' : '') },
        e('details', null,
          e('summary', null,
            e('span', { className: 'wspan-sc-che' }, '▶'),
            e('span', { className: labelCls + (streaming ? ' wspan-sc-shimmer' : '') }, label),
            meta ? e('span', { className: 'wspan-sc-meta' }, meta) : null),
          e('div', { className: 'wspan-sc-body' }, bodyChildren)))
    }

    function Panel(props) {
      const useSessions = props && props.useSessions
      const cwd = useSessions ? useSessions(function (s) {
        const c = s.current
        if (!c) return undefined
        const row = s.byId[c]
        return row ? row.cwd : undefined
      }) : undefined
      const sessionId = useSessions ? useSessions(function (s) { return s.current }) : undefined

      const tabState = React.useState('files')
      const tab = tabState[0]
      const setTab = tabState[1]
      const savedLayout = React.useMemo(function () { return loadSavedLayout() }, [])
      const collapsedState = React.useState(savedLayout ? savedLayout.collapsed : false)
      const collapsed = collapsedState[0]
      const setCollapsed = collapsedState[1]
      const openWState = React.useState(savedLayout ? savedLayout.openW : DEFAULT_OPEN_W)
      const openW = openWState[0]
      const setOpenW = openWState[1]
      const folderWState = React.useState(savedLayout ? savedLayout.folderW : DEFAULT_FOLDER)
      const folderW = folderWState[0]
      const setFolderW = folderWState[1]
      const gitHState = React.useState(null)
      const gitH = gitHState[0]
      const setGitH = gitHState[1]
      const dragRef = React.useRef(null)       // 在途拖拽（ref 避免 state 闭包陈旧丢 pointermove）
      const rootRef = React.useRef(null)       // 面板宿主层元素（transform 降级检测用）
      const rootState = React.useState(undefined)
      const root = rootState[0]
      const setRoot = rootState[1]
      const rootErrState = React.useState(undefined)
      const rootErr = rootErrState[0]
      const setRootErr = rootErrState[1]
      const nodesState = React.useState({})
      const nodes = nodesState[0]
      const setNodes = nodesState[1]
      const expandedState = React.useState({})
      const expanded = expandedState[0]
      const setExpanded = expandedState[1]
      const csState = React.useState({ loading: false, isRepo: true, changes: [], truncated: false, error: undefined })
      const cs = csState[0]
      const setCs = csState[1]
      const gitState = React.useState({ loading: false, isRepo: true, entries: [], error: undefined })
      const git = gitState[0]
      const setGit = gitState[1]
      const expandedCState = React.useState({})
      const expandedC = expandedCState[0]
      const setExpandedC = expandedCState[1]
      const commitFilesState = React.useState({})
      const commitFiles = commitFilesState[0]
      const setCommitFiles = commitFilesState[1]
      const detailState = React.useState(undefined)
      const detail = detailState[0]
      const setDetail = detailState[1]
      const menuState = React.useState(null)
      const menu = menuState[0]
      const setMenu = menuState[1]
      const renamePathState = React.useState(null)
      const renamePath = renamePathState[0]
      const setRenamePath = renamePathState[1]
      const renameValState = React.useState('')
      const renameVal = renameValState[0]
      const setRenameVal = renameValState[1]
      const deletePathState = React.useState(null)
      const deletePath = deletePathState[0]
      const setDeletePath = deletePathState[1]
      const fileErrState = React.useState(null)
      const fileErr = fileErrState[0]
      const setFileErr = fileErrState[1]
      const hoverHashState = React.useState(null)
      const hoverHash = hoverHashState[0]
      const setHoverHash = hoverHashState[1]
      const hoverInfoState = React.useState(null)
      const hoverInfo = hoverInfoState[0]
      const setHoverInfo = hoverInfoState[1]
      const hoverPosState = React.useState(null)
      const hoverPos = hoverPosState[0]
      const setHoverPos = hoverPosState[1]
      const searchState = React.useState('')
      const searchQuery = searchState[0]
      const setSearchQuery = searchState[1]
      const searchResState = React.useState(null)
      const searchRes = searchResState[0]
      const setSearchRes = searchResState[1]
      const commitOpenState = React.useState(false)
      const commitOpen = commitOpenState[0]
      const setCommitOpen = commitOpenState[1]
      const commitMsgState = React.useState('')
      const commitMsg = commitMsgState[0]
      const setCommitMsg = commitMsgState[1]
      const gitBusyState = React.useState(false)
      const gitBusy = gitBusyState[0]
      const setGitBusy = gitBusyState[1]
      const gitErrState = React.useState(null)
      const gitErr = gitErrState[0]
      const setGitErr = gitErrState[1]

      function onCommitHover(hash, ev) {
        if (!hash || hoverHash === hash) return
        setHoverHash(hash)
        setHoverPos({ x: ev.clientX, y: ev.clientY })
        setHoverInfo(null)
        apiCall('gitCommitInfo', { root: root, hash: hash }).then(function (r) {
          if (r && r.ok) setHoverInfo(r)
          else setHoverInfo({ author: '', time: '', message: (r && r.error) || '获取失败' })
        }).catch(function (err) { setHoverInfo({ author: '', time: '', message: String((err && err.message) || err) }) })
      }

      function onCommitLeave() { setHoverHash(null); setHoverInfo(null); setHoverPos(null) }

      function loadDir(path) {
        setNodes(function (prev) {
          const cur = prev[path] || {}
          return Object.assign({}, prev, { [path]: Object.assign({}, cur, { loading: true, error: undefined }) })
        })
        apiCall('listDir', { path: path }).then(function (r) {
          setNodes(function (prev) {
            const cur = prev[path] || {}
            if (!r || !r.ok) return Object.assign({}, prev, { [path]: Object.assign({}, cur, { loading: false, loaded: true, error: (r && r.error) || '读取失败' }) })
            return Object.assign({}, prev, { [path]: Object.assign({}, cur, { loading: false, loaded: true, entries: r.entries || [] }) })
          })
        }).catch(function (err) {
          setNodes(function (prev) {
            const cur = prev[path] || {}
            return Object.assign({}, prev, { [path]: Object.assign({}, cur, { loading: false, loaded: true, error: (err && err.message) || String(err) }) })
          })
        })
      }

      function refreshDir(path) {
        return apiCall('listDir', { path: path }).then(function (r) {
          if (!r || !r.ok) return
          setNodes(function (prev) {
            const cur = prev[path]
            const oldEntries = (cur && cur.entries) || []
            const newEntries = r.entries || []
            if (sameEntries(oldEntries, newEntries)) return prev
            return Object.assign({}, prev, { [path]: Object.assign({}, cur, { loaded: true, loading: false, entries: newEntries, error: undefined }) })
          })
        }).catch(function () {})
      }

      // 自动刷新单在途（借鉴 better subagent-live 的「单批量 + 单在途」原则）：
      // 上一轮未返回则跳过本轮，避免慢目录/慢 git 下轮询叠票。
      let treeBusy = false
      function refreshTree() {
        if (!root || treeBusy) return
        treeBusy = true
        const jobs = [refreshDir(root)].concat(Object.keys(expanded).map(function (p) { return refreshDir(p) }))
        Promise.all(jobs).catch(function () {}).finally(function () { treeBusy = false })
      }

      function loadStatus() {
        setCs({ loading: true, isRepo: true, changes: [], truncated: false, error: undefined })
        apiCall('gitStatus', { root: root }).then(function (r) {
          if (!r || !r.ok) setCs({ loading: false, isRepo: true, changes: [], truncated: false, error: (r && r.error) || '获取变更失败' })
          else setCs({ loading: false, isRepo: r.isRepo !== false, changes: r.changes || [], truncated: r.truncated === true, error: undefined })
        }).catch(function (err) {
          setCs({ loading: false, isRepo: true, changes: [], truncated: false, error: (err && err.message) || String(err) })
        })
      }

      function loadGitLog() {
        setGit({ loading: true, isRepo: true, entries: [], error: undefined })
        apiCall('gitLog', { root: root }).then(function (r) {
          if (!r || !r.ok) setGit({ loading: false, isRepo: true, entries: [], error: (r && r.error) || '获取 git 历史失败' })
          else setGit({ loading: false, isRepo: r.isRepo !== false, entries: r.entries || [], error: undefined })
        }).catch(function (err) {
          setGit({ loading: false, isRepo: true, entries: [], error: (err && err.message) || String(err) })
        })
      }

      let statusBusy = false   // 单在途：4s 轮询与暂存/还原后的手动刷新互不叠票（写成渲染闭包内变量，随 interval 实例存活）
      function refreshStatus() {
        if (statusBusy) return
        statusBusy = true
        apiCall('gitStatus', { root: root }).then(function (r) {
          if (!r || !r.ok) return
          setCs(function (prev) {
            const newChanges = r.changes || []
            const isRepo = r.isRepo !== false
            const truncated = r.truncated === true
            if (prev.isRepo === isRepo && prev.truncated === truncated && sameChanges(prev.changes, newChanges)) return prev
            return { loading: false, isRepo: isRepo, changes: newChanges, truncated: truncated, error: undefined }
          })
        }).catch(function () {}).finally(function () { statusBusy = false })
      }

      let gitLogBusy = false   // 单在途：同上
      function refreshGitLog() {
        if (gitLogBusy) return
        gitLogBusy = true
        apiCall('gitLog', { root: root }).then(function (r) {
          if (!r || !r.ok) return
          setGit(function (prev) {
            const newEntries = r.entries || []
            const isRepo = r.isRepo !== false
            if (prev.isRepo === isRepo && sameGitEntries(prev.entries, newEntries)) return prev
            return { loading: false, isRepo: isRepo, entries: newEntries, error: undefined }
          })
        }).catch(function () {}).finally(function () { gitLogBusy = false })
      }

      function gitStage(path) {
        setGitBusy(true); setGitErr(null)
        apiCall('gitStage', { root: root, path: path }).then(function (r) {
          setGitBusy(false)
          if (!r || !r.ok) setGitErr((r && r.error) || '暂存失败')
          else refreshStatus()
        }).catch(function (err) { setGitBusy(false); setGitErr((err && err.message) || String(err)) })
      }

      function gitUnstage(path) {
        setGitBusy(true); setGitErr(null)
        apiCall('gitUnstage', { root: root, path: path }).then(function (r) {
          setGitBusy(false)
          if (!r || !r.ok) setGitErr((r && r.error) || '取消暂存失败')
          else refreshStatus()
        }).catch(function (err) { setGitBusy(false); setGitErr((err && err.message) || String(err)) })
      }

      function askRestore(path) {
        if (!window.confirm('确认还原 ' + path + ' ？工作区的未提交改动将丢失。')) return
        setGitBusy(true); setGitErr(null)
        apiCall('gitRestore', { root: root, path: path }).then(function (r) {
          setGitBusy(false)
          if (!r || !r.ok) setGitErr((r && r.error) || '还原失败')
          else refreshStatus()
        }).catch(function (err) { setGitBusy(false); setGitErr((err && err.message) || String(err)) })
      }

      function doCommit() {
        const msg = commitMsg.trim()
        if (!msg) { setGitErr('提交说明不能为空'); return }
        setGitBusy(true); setGitErr(null)
        apiCall('gitCommit', { root: root, message: msg }).then(function (r) {
          setGitBusy(false)
          if (!r || !r.ok) setGitErr((r && r.error) || '提交失败')
          else { setCommitOpen(false); setCommitMsg(''); refreshStatus(); refreshGitLog() }
        }).catch(function (err) { setGitBusy(false); setGitErr((err && err.message) || String(err)) })
      }

      function loadCommitFiles(hash) {
        setCommitFiles(function (prev) {
          const cur = prev[hash] || {}
          return Object.assign({}, prev, { [hash]: Object.assign({}, cur, { loading: true, error: undefined }) })
        })
        apiCall('gitCommitFiles', { root: root, hash: hash }).then(function (r) {
          setCommitFiles(function (prev) {
            const cur = prev[hash] || {}
            if (!r || !r.ok) return Object.assign({}, prev, { [hash]: Object.assign({}, cur, { loading: false, loaded: true, error: (r && r.error) || '获取文件列表失败' }) })
            return Object.assign({}, prev, { [hash]: Object.assign({}, cur, { loading: false, loaded: true, files: r.files || [] }) })
          })
        }).catch(function (err) {
          setCommitFiles(function (prev) {
            const cur = prev[hash] || {}
            return Object.assign({}, prev, { [hash]: Object.assign({}, cur, { loading: false, loaded: true, error: (err && err.message) || String(err) }) })
          })
        })
      }

      function toggleCommit(hash) {
        if (expandedC[hash]) {
          setExpandedC(function (prev) { const n = Object.assign({}, prev); delete n[hash]; return n })
        } else {
          setExpandedC(function (prev) { return Object.assign({}, prev, { [hash]: true }) })
          const st = commitFiles[hash]
          if (!(st && (st.loaded || st.loading))) loadCommitFiles(hash)
        }
      }

      function openFile(node) {
        const isImg = /\.(png|jpe?g|gif|webp|svg|bmp|ico)$/i.test(node.name)
        const isPdf = /\.pdf$/i.test(node.name)
        if (isImg || isPdf) {
          setDetail({ kind: isImg ? 'image' : 'pdf', name: node.name, mediaUrl: '/wspan/file?path=' + encodeURIComponent(node.path) })
          return
        }
        setDetail({ kind: 'loading', name: node.name })
        apiCall('readFile', { path: node.path }).then(function (r) {
          if (!r || !r.ok) setDetail({ kind: 'error', name: node.name, error: (r && r.error) || '读取失败' })
          else {
            const name = r.name || node.name
            const isMd = /\.(md|markdown|mdown|mkd|mdx)$/i.test(name)
            const isHtml = /\.(html?|xhtml)$/i.test(name)
            const kind = isMd ? 'md' : (isHtml ? 'html' : 'code')
            setDetail({ kind: kind, name: name, text: r.text || '', truncated: !!r.truncated, dir: parentOf(node.path) })
          }
        }).catch(function (err) {
          setDetail({ kind: 'error', name: node.name, error: (err && err.message) || String(err) })
        })
      }

      function openDiff(change) {
        setDetail({ kind: 'loading', name: change.path })
        apiCall('gitDiff', { root: root, path: change.path, status: change.status }).then(function (r) {
          if (!r || !r.ok) setDetail({ kind: 'error', name: change.path, error: (r && r.error) || '获取 diff 失败' })
          else setDetail({ kind: 'diff', name: change.path, diffText: r.diffText || '', truncated: !!r.truncated })
        }).catch(function (err) {
          setDetail({ kind: 'error', name: change.path, error: (err && err.message) || String(err) })
        })
      }

      function openCommitFile(hash, path) {
        setDetail({ kind: 'loading', name: path })
        apiCall('gitCommitFileDiff', { root: root, hash: hash, path: path }).then(function (r) {
          if (!r || !r.ok) setDetail({ kind: 'error', name: path, error: (r && r.error) || '获取文件 diff 失败' })
          else setDetail({ kind: 'diff', name: path, diffText: r.diffText || '', truncated: !!r.truncated })
        }).catch(function (err) {
          setDetail({ kind: 'error', name: path, error: (err && err.message) || String(err) })
        })
      }

      function toggle(node) {
        if (expanded[node.path]) {
          setExpanded(function (prev) { const n = Object.assign({}, prev); delete n[node.path]; return n })
        } else {
          setExpanded(function (prev) { return Object.assign({}, prev, { [node.path]: true }) })
          const st = nodes[node.path]
          if (!(st && (st.loaded || st.loading))) loadDir(node.path)
        }
      }

      function toggleMenu(node, ev) {
        setRenamePath(null)
        setDeletePath(null)
        setFileErr(null)
        if (menu && menu.path === node.path) { setMenu(null); return }
        if (!ev || !ev.currentTarget) return
        const r = ev.currentTarget.getBoundingClientRect()
        const w = 158
        const left = Math.max(8, r.right - w)
        const top = Math.max(8, Math.min(r.bottom + 4, (window.innerHeight || 0) - 128))
        setMenu({ path: node.path, name: node.name, left: left, top: top })
      }

      function startRename(path, name) {
        setMenu(null)
        setRenamePath(path)
        setRenameVal(name)
        setDeletePath(null)
        setFileErr(null)
      }

      function commitRename() {
        const path = renamePath
        const nn = renameVal
        if (!path || !nn || nn.trim() === '') { setRenamePath(null); return }
        apiCall('renameFile', { path: path, newName: nn }).then(function (r) {
          setRenamePath(null)
          if (r && r.ok) { setFileErr(null); loadDir(parentOf(path)) }
          else setFileErr((r && r.error) || '重命名失败')
        }).catch(function (err) {
          setRenamePath(null)
          setFileErr((err && err.message) || String(err))
        })
      }

      function cancelRename() { setRenamePath(null) }

      function askDelete(path) {
        setMenu(null)
        setDeletePath(path)
        setRenamePath(null)
        setFileErr(null)
      }

      function confirmDelete() {
        const path = deletePath
        if (!path) { setDeletePath(null); return }
        apiCall('deleteFile', { path: path }).then(function (r) {
          setDeletePath(null)
          if (r && r.ok) { setFileErr(null); loadDir(parentOf(path)) }
          else setFileErr((r && r.error) || '删除失败')
        }).catch(function (err) {
          setDeletePath(null)
          setFileErr((err && err.message) || String(err))
        })
      }

      function cancelDelete() { setDeletePath(null) }

      function revealInExplorer(path) {
        setMenu(null)
        apiCall('revealInExplorer', { path: path }).then(function (r) {
          if (!r || !r.ok) setFileErr((r && r.error) || '打开文件管理器失败')
        }).catch(function (err) { setFileErr((err && err.message) || String(err)) })
      }

      function referenceFile(path) {
        if (!sessionId || !cwd) return
        const conversation = ctx.get('conversation')
        if (!conversation) return
        let input
        try { input = conversation.input && conversation.input.shell ? conversation.input.shell(sessionId) : undefined } catch (e) { input = undefined }
        if (!input) return
        const text = '@' + relativeTo(cwd, path)
        let draft = ''
        try { draft = (input.state && input.state.getSnapshot ? input.state.getSnapshot().draft : '') || '' } catch (e) {}
        try { input.setDraft(draft.trim() === '' ? text : draft + ' ' + text) } catch (e) {}
      }

      React.useEffect(function () {
        if (!menu) return
        // 点击任意外部区域（含 DSH UI）关闭菜单；菜单项与「⋯」按钮内的点击不关。
        function onDown(ev) {
          const t = ev && ev.target
          if (t && t.closest && (t.closest('.wspan-popmenu') || t.closest('.wspan-more'))) return
          setMenu(null)
        }
        document.addEventListener('mousedown', onDown, true)
        return function () { document.removeEventListener('mousedown', onDown, true) }
      }, [menu])

      React.useEffect(function () {
        if (cwd) { setRoot(cwd); setRootErr(undefined) }
        else {
          apiCall('getRoot').then(function (r) {
            if (r && r.ok) setRoot(r.root)
            else setRootErr((r && r.error) || '未检测到工作目录')
          }).catch(function (err) { setRootErr((err && err.message) || String(err)) })
        }
      }, [cwd])

      React.useEffect(function () {
        if (!root) return
        loadGitLog()
      }, [root])

      React.useEffect(function () {
        if (!root) return
        if (tab === 'files') {
          const st = nodes[root]
          if (!(st && (st.loaded || st.loading))) loadDir(root)
        } else {
          loadStatus()
        }
      }, [tab, root])

      React.useEffect(function () {
        if (!root || tab !== 'files' || collapsed) return
        const id = setInterval(refreshTree, 2000)
        return function () { clearInterval(id) }
      }, [root, expanded, tab, collapsed])

      React.useEffect(function () {
        if (!root || collapsed) return
        const id = setInterval(function () {
          refreshStatus()
          refreshGitLog()
        }, 4000)
        return function () { clearInterval(id) }
      }, [root, collapsed])

      // 把会话区(中间列)向左推，给右侧停靠面板让出宽度：宽度写入 <html> 的 --dsh-wspan-push 变量
      // （选择器见 CSS 模板：data 属性复合为主 + 哈希类兜底）；折叠归零，非拖拽时带过渡动画。
      React.useEffect(function () {
        const w = collapsed ? 0 : Math.round(detail ? openW : folderW)
        const de = document.documentElement
        if (w > 0) de.style.setProperty('--dsh-wspan-push', w + 'px')
        else de.style.removeProperty('--dsh-wspan-push')
      }, [collapsed, detail, openW, folderW])

      // 卸载时移除推挤变量：面板从 DOM 卸载后若残留 --dsh-wspan-push，
      // 会话区会被永久向左推（热更新/会话切换场景），拆成独立 effect 保证只清不写。
      React.useEffect(function () {
        return function () { document.documentElement.style.removeProperty('--dsh-wspan-push') }
      }, [])

      React.useEffect(function () {
        const q = searchQuery.trim()
        if (!root || q === '') { setSearchRes(null); return }
        const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null
        const timer = setTimeout(function () {
          apiCall('fsSearch', { root: root, query: q }, ctrl ? ctrl.signal : undefined).then(function (r) {
            if (ctrl && ctrl.signal.aborted) return
            if (!r || !r.ok) setSearchRes({ error: (r && r.error) || '搜索失败' })
            else setSearchRes({ matches: r.matches || [], truncated: !!r.truncated })
          })
        }, 300)
        return function () {
          clearTimeout(timer)
          if (ctrl) ctrl.abort()
        }
      }, [root, searchQuery])

      function clampLayout() {
        const maxPanel = Math.max(MIN_FOLDER, (window.innerWidth || 0) - LEFT_MARGIN)
        setOpenW(function (w) { return Math.min(maxPanel, w) })
        setFolderW(function (w) { return Math.max(MIN_FOLDER, Math.min(maxPanel, w)) })
      }

      React.useEffect(function () {
        function onResize() { clampLayout() }
        window.addEventListener('resize', onResize)
        return function () { window.removeEventListener('resize', onResize) }
      }, [])

      // 面板宿主层降级检测（借鉴 better [data-dsh-panel-host-degraded]）：
      // 祖先链出现 transform/filter/will-change 会劫持 fixed 含块（桌面壳中间层），
      // 命中则宿主层退化为 absolute 跟随文档流。
      React.useEffect(function () {
        const host = rootRef.current
        if (!host) return
        let el = host.parentElement
        let bad = false
        while (el && el !== document.documentElement) {
          let st = null
          try { st = window.getComputedStyle(el) } catch (e) {}
          if (st && ((st.transform !== 'none' && st.transform !== 'matrix(1, 0, 0, 1, 0, 0)') || (st.filter !== 'none') || st.willChange === 'transform')) { bad = true; break }
          el = el.parentElement
        }
        if (bad) host.setAttribute('data-dsh-wspan-degraded', '')
        else host.removeAttribute('data-dsh-wspan-degraded')
      }, [])

      React.useEffect(function () {
        const t = setTimeout(function () {
          try { localStorage.setItem(LS_KEY, JSON.stringify({ openW: openW, folderW: folderW, collapsed: collapsed })) } catch (e) {}
        }, 200)
        return function () { clearTimeout(t) }
      }, [openW, folderW, collapsed])

      // 把 openFile 暴露给聊天区文件打开拦截（openPath 包装器调用）。
      React.useEffect(function () {
        panelOpenFile = function (path) {
          setCollapsed(false)
          const s = String(path || '')
          const abs = /^([a-zA-Z]:[\\/]|[\\/])/.test(s) ? s : (root ? root.replace(/[\\/]+$/, '') + '/' + s.replace(/\\/g, '/') : s)
          openFile({ name: basename(abs), path: abs })
        }
        return function () { panelOpenFile = null }
      })

      if (collapsed) {
        return e('div', { className: 'wspan-collapsed', onClick: function () { setCollapsed(false) } }, '工作区')
      }

      function capture(ev) {
        if (ev.currentTarget && ev.currentTarget.setPointerCapture) ev.currentTarget.setPointerCapture(ev.pointerId)
      }
      // 拖拽收口（借鉴 dsh-better-sidebar Sidebar.tsx abortDrag 思路）：
      // 在途拖拽存 ref，pointermove 不因 state 闭包陈旧被丢弃（快速甩动不丢帧）；
      // pointercancel / lostpointercapture 与正常 pointerup 走同一收口：最后已知位置已由
      // onMove 实时写入 state，绝不回滚；endDrag 幂等，双触发（cancel→capture-lost）只生效一次。
      function beginDrag(d) {
        dragRef.current = d
        document.body.setAttribute('data-dsh-wspan-dragging', '')
      }
      function endDrag() {
        if (!dragRef.current) return
        dragRef.current = null
        document.body.removeAttribute('data-dsh-wspan-dragging')
      }
      function onEdgeDown(ev) {
        const W = detail ? openW : folderW
        beginDrag({ kind: 'edge', viewport: ev.clientX + W })
        capture(ev)
      }
      function onDivDown(ev) {
        beginDrag({ kind: 'div', viewport: ev.clientX + folderW })
        capture(ev)
      }
      function onGitDivDown(ev) {
        let viewportH = 0
        const parent = ev.currentTarget && ev.currentTarget.parentElement
        if (parent && parent.getBoundingClientRect) viewportH = parent.getBoundingClientRect().bottom
        else viewportH = ev.clientY + (gitH === null ? 200 : gitH)
        beginDrag({ kind: 'gitdiv', viewportH: viewportH })
        capture(ev)
      }
      function onMove(ev) {
        const d = dragRef.current
        if (!d) return
        if (d.kind === 'edge') {
          const max = d.viewport - LEFT_MARGIN
          const w = Math.min(max, d.viewport - ev.clientX)
          if (detail) setOpenW(Math.max(MIN_DETAIL + folderW + DIV_W, w))
          else setFolderW(Math.max(MIN_FOLDER, w))
        } else if (d.kind === 'div') {
          const maxF = openW - MIN_DETAIL - DIV_W
          const f = Math.max(MIN_FOLDER, Math.min(maxF, d.viewport - ev.clientX))
          setFolderW(f)
        } else if (d.kind === 'gitdiv') {
          const maxG = d.viewportH - MIN_TOP
          const h = Math.max(MIN_GIT, Math.min(maxG, d.viewportH - ev.clientY))
          setGitH(h)
        }
      }

      function openSearchResult(rel) {
        if (!root) return
        const abs = root.replace(/[\\/]+$/, '') + '/' + String(rel).replace(/\\/g, '/')
        openFile({ name: basename(rel), path: abs })
      }

      function renderSearchResults() {
        if (!searchRes) return e('div', { className: 'wspan-note' }, '搜索中…')
        if (searchRes.error) return e('div', { className: 'wspan-note wspan-err' }, searchRes.error)
        const kids = []
        if (searchRes.matches.length === 0) kids.push(e('div', { className: 'wspan-note' }, '无匹配文件'))
        else searchRes.matches.forEach(function (rel) {
          kids.push(e('div', { key: rel, className: 'wspan-row wspan-row-file', style: { paddingLeft: '8px' }, title: rel, onClick: function () { openSearchResult(rel) } },
            e('span', { className: 'wspan-name' }, rel)))
        })
        if (searchRes.truncated) kids.push(e('div', { className: 'wspan-note' }, '搜索范围过大，结果可能不完整'))
        return e('div', { className: 'wspan-tree' }, kids)
      }

      function renderFilesTop() {
        const header = e('div', { className: 'wspan-breadcrumb' }, root || '')
        const searchBox = e('div', { className: 'wspan-search' },
          e('input', { className: 'wspan-search-input', value: searchQuery, placeholder: '搜索文件名…', spellCheck: false, onChange: function (ev) { setSearchQuery(ev.target.value) } }))
        const errNote = fileErr ? e('div', { className: 'wspan-note wspan-err' }, fileErr) : null
        let body
        if (searchQuery.trim() !== '' && root) {
          body = renderSearchResults()
        } else if (rootErr) body = e('div', { className: 'wspan-note' }, rootErr)
        else if (!root) body = e('div', { className: 'wspan-note' }, '未检测到工作目录')
        else {
          const st = nodes[root]
          const row = e('div', { className: 'wspan-row wspan-row-dir', style: { paddingLeft: '8px' } },
            e('span', { className: 'wspan-arrow' }, '▾'),
            e('span', { className: 'wspan-ico' }, '🗀'),
            e('span', { className: 'wspan-name' }, basename(root)))
          const kids = []
          if (st && st.error) kids.push(e('div', { className: 'wspan-note', style: { paddingLeft: '24px' } }, st.error))
          else if (st && st.loading) kids.push(e('div', { className: 'wspan-note', style: { paddingLeft: '24px' } }, '加载中…'))
          else if (st && st.loaded) {
            if (st.entries.length === 0) kids.push(e('div', { className: 'wspan-note', style: { paddingLeft: '24px' } }, '（空）'))
            else st.entries.forEach(function (child) {
              kids.push(e(TreeNode, { key: child.path, node: child, depth: 1, expanded: expanded, nodes: nodes, onToggle: toggle, onOpen: openFile, fa: fa }))
            })
          }
          body = e('div', { className: 'wspan-tree' }, row, kids)
        }
        return e('div', { className: 'wspan-explorer-top' }, header, searchBox, errNote, body)
      }

      function renderDiffTop() {
        const count = cs.changes.length
        const canGit = cs.isRepo && count > 0 && !gitBusy
        const head = e('div', { className: 'wspan-diff-head' },
          e('span', null, '变更文件 (' + count + (cs.truncated ? '+' : '') + ')'),
          canGit ? e('button', { className: 'wspan-refresh', style: { marginLeft: 0 }, onClick: function () {
            setGitBusy(true); setGitErr(null)
            apiCall('gitStageAll', { root: root }).then(function (r) {
              setGitBusy(false)
              if (!r || !r.ok) setGitErr((r && r.error) || '全部暂存失败')
              else refreshStatus()
            }).catch(function (err) { setGitBusy(false); setGitErr((err && err.message) || String(err)) })
          } }, '全部暂存') : null,
          canGit ? e('button', { className: 'wspan-refresh', style: { marginLeft: 0 }, onClick: function () { setCommitOpen(!commitOpen); setGitErr(null) } }, '提交') : null,
          e('button', { className: 'wspan-refresh', onClick: function () { if (root) loadStatus() } }, '刷新'))
        let body
        if (cs.loading) body = e('div', { className: 'wspan-note' }, '加载中…')
        else if (cs.error) body = e('div', { className: 'wspan-note' }, cs.error)
        else if (!cs.isRepo) body = e('div', { className: 'wspan-note' }, '当前目录不是 git 仓库')
        else if (count === 0) body = e('div', { className: 'wspan-note' }, '没有已修改的文件')
        else {
          const kids = []
          const groups = [
            { title: '已暂存', key: 's', list: cs.changes.filter(isStagedCh) },
            { title: '未暂存', key: 'u', list: cs.changes.filter(isUnstagedCh) }
          ]
          groups.forEach(function (g) {
            if (g.list.length === 0) return
            kids.push(e('div', { key: g.key + '-sec', className: 'wspan-diff-sec' }, g.title + ' (' + g.list.length + ')'))
            g.list.forEach(function (ch) {
              const staged = isStagedCh(ch)
              kids.push(e('div', { key: g.key + ':' + ch.path, className: 'wspan-row wspan-row-file', style: { paddingLeft: '8px' }, onClick: function () { openDiff(ch) } },
                e('span', { className: 'wspan-badge wspan-badge-' + ch.status }, ch.status),
                e('span', { className: 'wspan-name' }, ch.path),
                staged ? e('button', { className: 'wspan-mini', title: '取消暂存', onClick: function (ev) { ev.stopPropagation(); gitUnstage(ch.path) } }, '−')
                  : e('button', { className: 'wspan-mini', title: '暂存', onClick: function (ev) { ev.stopPropagation(); gitStage(ch.path) } }, '+'),
                staged ? e('button', { className: 'wspan-mini wspan-danger', title: '还原工作区改动', onClick: function (ev) { ev.stopPropagation(); askRestore(ch.path) } }, '↺') : null))
            })
          })
          if (cs.truncated) kids.push(e('div', { className: 'wspan-note' }, '变更过多，仅显示前 2000 条'))
          body = e('div', { className: 'wspan-tree' }, kids)
        }
        const errNote = gitErr ? e('div', { className: 'wspan-note wspan-err' }, gitErr) : null
        let commitBar = null
        if (commitOpen) {
          commitBar = e('div', { className: 'wspan-commit' },
            e('input', { className: 'wspan-commit-input', value: commitMsg, placeholder: '提交说明（必填）', autoFocus: true, onChange: function (ev) { setCommitMsg(ev.target.value) }, onKeyDown: function (ev) { if (ev.key === 'Enter') doCommit(); else if (ev.key === 'Escape') setCommitOpen(false) } }),
            e('button', { className: 'wspan-commit-btn wspan-primary', onClick: doCommit }, '提交'),
            e('button', { className: 'wspan-commit-btn', onClick: function () { setCommitOpen(false) } }, '取消'))
        }
        return e('div', { className: 'wspan-explorer-top' }, head, commitBar, errNote, body)
      }

      function renderGit() {
        const head = e('div', { className: 'wspan-git-head' },
          e('span', null, '提交历史'),
          e('button', { className: 'wspan-refresh', onClick: function () { if (root) loadGitLog() } }, '刷新'))
        let body
        if (git.loading) body = e('div', { className: 'wspan-note' }, '加载中…')
        else if (git.error) body = e('div', { className: 'wspan-note' }, git.error)
        else if (!git.isRepo) body = e('div', { className: 'wspan-note' }, '当前目录不是 git 仓库')
        else if (git.entries.length === 0) body = e('div', { className: 'wspan-note' }, '没有提交记录')
        else {
          const rows = []
          git.entries.forEach(function (en, i) {
            const refs = refNames(en.refs)
            rows.push(e('div', { key: 'c' + i, className: 'gitlog-row', onClick: function () { if (en.hash) toggleCommit(en.hash) }, onMouseEnter: function (ev) { onCommitHover(en.hash, ev) }, onMouseLeave: onCommitLeave },
              e('span', { className: 'gitlog-graph' }, en.graph),
              refs.map(function (r, ri) { return e('span', { key: 'r' + i + '-' + ri, className: 'gitlog-ref' }, r) }),
              e('span', { className: 'gitlog-subject' }, ' ' + en.subject),
              e('span', { className: 'gitlog-time' }, (en.author ? en.author + ' · ' : '') + (en.time ? relativeTime(en.time) : ''))))
            if (en.hash && expandedC[en.hash]) {
              const st = commitFiles[en.hash]
              if (st && st.error) rows.push(e('div', { key: 'e' + i, className: 'wspan-note', style: { paddingLeft: '24px' } }, st.error))
              else if (st && st.loading) rows.push(e('div', { key: 'e' + i, className: 'wspan-note', style: { paddingLeft: '24px' } }, '加载中…'))
              else if (st && st.loaded) {
                if (st.files.length === 0) rows.push(e('div', { key: 'e' + i, className: 'wspan-note', style: { paddingLeft: '24px' } }, '（无文件变更）'))
                else st.files.forEach(function (f, j) {
                  rows.push(e('div', { key: 'f' + i + '-' + j, className: 'wspan-row wspan-row-file', style: { paddingLeft: '24px' }, onClick: function () { openCommitFile(en.hash, f.path) } },
                    e('span', { className: 'wspan-badge wspan-badge-' + fileStatusClass(f.status) }, f.status),
                    e('span', { className: 'wspan-name' }, f.path)))
                })
              }
            }
          })
          body = e('div', { className: 'gitlog' }, rows)
        }
        const gitStyle = gitH === null ? { flex: '1 1 0', minHeight: MIN_GIT + 'px' } : { flex: '0 0 ' + gitH + 'px' }
        return e('div', { className: 'wspan-git', style: gitStyle }, head, body)
      }

      function renderExplorer() {
        const topEl = tab === 'files' ? renderFilesTop() : renderDiffTop()
        const st = detail ? { flex: '0 0 ' + folderW + 'px' } : undefined
        return e('div', { className: 'wspan-explorer', style: st },
          topEl,
          e('div', { className: 'wspan-git-divider', onPointerDown: onGitDivDown, onPointerMove: onMove, onPointerUp: endDrag, onPointerCancel: endDrag, onLostPointerCapture: endDrag }),
          renderGit())
      }

      function renderDetail() {
        if (!detail) return null
        const head = e('div', { className: 'wspan-detail-head' },
          e('span', { className: 'wspan-detail-name' }, detail.name || ''),
          e('button', { className: 'wspan-detail-close', onClick: function () { setDetail(undefined) } }, '✕'))
        let body
        if (detail.kind === 'loading') body = e('div', { className: 'wspan-note' }, '加载中…')
        else if (detail.kind === 'error') body = e('div', { className: 'wspan-note' }, detail.error)
        else if (detail.kind === 'code') body = e(CodeView, { text: detail.text, truncated: detail.truncated })
        else if (detail.kind === 'md') body = e(MarkdownView, { text: detail.text, dir: detail.dir })
        else if (detail.kind === 'html') body = e(HtmlView, { text: detail.text, dir: detail.dir })
        else if (detail.kind === 'image') body = e('div', { className: 'wspan-img' }, e('img', { src: detail.mediaUrl, alt: detail.name, title: detail.name }))
        else if (detail.kind === 'pdf') body = e('div', { className: 'wspan-pdf' }, e('iframe', { src: detail.mediaUrl, title: detail.name }))
        else if (detail.kind === 'diff') {
          const detailW = openW - folderW - DIV_W
          if (detailW >= SS_MIN) body = e(SideBySideDiffView, { diffText: detail.diffText, truncated: detail.truncated })
          else body = e(DiffView, { diffText: detail.diffText, truncated: detail.truncated })
        }
        return e('div', { className: 'wspan-detail' }, head, body)
      }

      const panelW = detail ? openW : folderW
      const divider = detail ? e('div', { className: 'wspan-divider', onPointerDown: onDivDown, onPointerMove: onMove, onPointerUp: endDrag, onPointerCancel: endDrag, onLostPointerCapture: endDrag }) : null
      const fa = { menu: menu, renamePath: renamePath, renameVal: renameVal, deletePath: deletePath, toggleMenu: toggleMenu, startRename: startRename, setRenameVal: setRenameVal, commitRename: commitRename, cancelRename: cancelRename, askDelete: askDelete, confirmDelete: confirmDelete, cancelDelete: cancelDelete, revealInExplorer: revealInExplorer, referenceFile: referenceFile }
      return e('div', { className: 'wspan-root', ref: rootRef },
        e('div', { className: 'wspan-panel', style: { width: panelW + 'px' } },
          e('div', { className: 'wspan-handle', onPointerDown: onEdgeDown, onPointerMove: onMove, onPointerUp: endDrag, onPointerCancel: endDrag, onLostPointerCapture: endDrag }),
          e('div', { className: 'wspan-head' },
            e('span', { className: 'wspan-title' }, '工作区'),
            e('div', { className: 'wspan-tabs' },
              e('button', { className: 'wspan-tab' + (tab === 'files' ? ' wspan-active' : ''), onClick: function () { setTab('files') } }, '文件'),
              e('button', { className: 'wspan-tab' + (tab === 'diff' ? ' wspan-active' : ''), onClick: function () { setTab('diff') } }, '差异'),
              e('button', { className: 'wspan-tab' + (tab === 'chat' ? ' wspan-active' : ''), onClick: function () { setTab('chat') } }, '侧边对话')),
            e('button', { className: 'wspan-collapse', onClick: function () { setCollapsed(true) } }, '›')),
          e('div', { className: 'wspan-body' },
            tab === 'chat'
              ? e(SideChatView, { useSessions: useSessions })
              : e('div', { className: 'wspan-body' }, renderDetail(), divider, renderExplorer()))),
        hoverHash ? e('div', { className: 'wspan-tip', style: { left: (hoverPos ? hoverPos.x + 14 : 0) + 'px', top: (hoverPos ? hoverPos.y + 14 : 0) + 'px' } },
          e('div', { className: 'wspan-tip-author' }, hoverInfo ? hoverInfo.author : '加载中…'),
          e('div', { className: 'wspan-tip-time' }, hoverInfo ? hoverInfo.time : ''),
          e('div', { className: 'wspan-tip-msg' }, hoverInfo ? (hoverInfo.message || '（无提交说明）') : '')) : null,
        menu ? e('div', { className: 'wspan-popmenu', style: { left: menu.left + 'px', top: menu.top + 'px' } },
          e('button', { className: 'wspan-menu-btn', onClick: function () { revealInExplorer(menu.path) } }, '从文件管理器打开'),
          e('button', { className: 'wspan-menu-btn', onClick: function () { startRename(menu.path, menu.name) } }, '重命名'),
          e('button', { className: 'wspan-menu-btn wspan-danger', onClick: function () { askDelete(menu.path) } }, '删除')) : null)
    }

    slots.inject('shell.overlay', function () {
      return slots.register({ name: 'shell.overlay', id: 'wspan-panel' }, function SafePanel(props) {
        return e(ErrorBoundary, null, e(Panel, props))
      })
    })

    // 聊天区文件打开拦截：包住 workspaces.openPath（聊天里所有文件打开的入口），
    // 有面板时在右侧预览打开，否则放行原方法（系统默认应用）。
    const workspaces = ctx.get('workspaces')
    if (workspaces && typeof workspaces.openPath === 'function') {
      ctx.effect(function () {
        const original = workspaces.openPath
        workspaces.openPath = function (path) {
          if (panelOpenFile) {
            panelOpenFile(path)
            return Promise.resolve()
          }
          return original.call(workspaces, path)
        }
        return function () { workspaces.openPath = original }
      }, 'dsh-workspace-sidebar: 聊天文件打开拦截')
    }
}

    exports.apply = apply;
    exports.inject = ["slots"];
    return module.exports;
  }
});
