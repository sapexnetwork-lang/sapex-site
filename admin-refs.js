/* admin-refs.js: "References" rows for the Blog "Add a Post" form in admin.html.
 *
 * Loaded AFTER admin.js. It does not change admin.js. It adds a References block under the article body. On Publish it
 * appends the rows to the body as a "## References" section ("Title: https://link" per paragraph, or just the title when
 * there is no link). Social_bot.py already turns that section into the page's References list and the JSON-LD citations.
 * When a post is opened with Edit, its "## References" section is moved out of the body into the rows.
 * Safe to remove: without this file the form works as before (references can still be typed into the body by hand).
 */
(function () {
  'use strict';

  var body = document.getElementById('blog-form-body');
  var postBtn = document.getElementById('blog-post-btn');
  if (!body || !postBtn) return;
  var statusEl = document.getElementById('blog-form-status');
  var rowsEl;

  // ---------- parsing helpers (mirror Social_bot._body_reference_sources) ----------
  function splitRefs(text) {
    var lines = String(text || '').split('\n');
    var start = -1, i;
    for (i = 0; i < lines.length; i++) {
      if (/^##[ \t]+References[ \t]*$/i.test(lines[i])) { start = i; break; }
    }
    if (start < 0) return { found: false, before: String(text || ''), refs: '', after: '' };
    var end = lines.length;
    for (i = start + 1; i < lines.length; i++) {
      if (/^##[ \t]+/.test(lines[i])) { end = i; break; }
    }
    return {
      found: true,
      before: lines.slice(0, start).join('\n'),
      refs: lines.slice(start + 1, end).join('\n'),
      after: lines.slice(end).join('\n')
    };
  }

  function parseRefs(text) {
    var out = [];
    String(text || '').trim().split(/\n\s*\n/).forEach(function (para) {
      para = para.replace(/\s*\n\s*/g, ' ').trim();
      if (!para) return;
      var m = para.match(/https?:\/\/[^\s<>"]+/);
      if (m) {
        var url = m[0].replace(/[.,;)]+$/, '');
        var title = para.slice(0, m.index).replace(/[\s:|\-–—]+$/, '').trim();
        out.push({ title: title, url: url });
      } else {
        out.push({ title: para, url: '' });
      }
    });
    return out;
  }

  function serialize(rows) {
    return rows.map(function (r) {
      if (r.title && r.url) return r.title + ': ' + r.url;
      return r.url || r.title;
    }).join('\n\n');
  }

  // ---------- UI ----------
  function buildBlock() {
    var block = document.createElement('div');
    block.id = 'blog-refs-block';
    block.style.marginTop = '14px';
    var label = document.createElement('label');
    label.className = 'ad-field-label';
    label.textContent = 'References (optional)';
    var hint = document.createElement('p');
    hint.className = 'tab-hint';
    hint.style.margin = '0 0 8px';
    hint.textContent = 'One row per source: a name and, when there is one, its link (https://...). A row with no link is shown as plain text, for example "SaPEX NEXUS signal history, November 2026". Rows are added to the end of the article under "References".';
    rowsEl = document.createElement('div');
    rowsEl.id = 'blog-refs-rows';
    var add = document.createElement('button');
    add.type = 'button';
    add.id = 'blog-refs-add';
    add.className = 'btn-ghost-small';
    add.style.width = 'auto';
    add.style.marginTop = '6px';
    add.textContent = '+ Add reference';
    add.addEventListener('click', function () { addRow('', '', true); });
    block.appendChild(label);
    block.appendChild(hint);
    block.appendChild(rowsEl);
    block.appendChild(add);
    body.insertAdjacentElement('afterend', block);
  }

  function addRow(title, url, focus) {
    var row = document.createElement('div');
    row.className = 'blog-refs-row';
    row.style.cssText = 'display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:8px;';
    var t = document.createElement('input');
    t.type = 'text';
    t.className = 'input-field blog-refs-title';
    t.style.cssText = 'flex:1 1 240px;min-width:0;';
    t.placeholder = 'Source name, e.g. CoinMarketCap weekly data';
    t.setAttribute('aria-label', 'Reference name');
    t.value = title || '';
    var u = document.createElement('input');
    u.type = 'url';
    u.className = 'input-field blog-refs-url';
    u.style.cssText = 'flex:1 1 260px;min-width:0;';
    u.placeholder = 'https://... (optional)';
    u.setAttribute('aria-label', 'Reference link');
    u.value = url || '';
    var rm = document.createElement('button');
    rm.type = 'button';
    rm.className = 'btn-ghost-small';
    rm.style.cssText = 'width:auto;margin:0;';
    rm.textContent = 'Remove';
    rm.addEventListener('click', function () { row.remove(); });
    row.appendChild(t);
    row.appendChild(u);
    row.appendChild(rm);
    rowsEl.appendChild(row);
    if (focus) t.focus();
    return row;
  }

  function readRows() {
    return Array.prototype.map.call(rowsEl.querySelectorAll('.blog-refs-row'), function (row) {
      return {
        el: row,
        title: row.querySelector('.blog-refs-title').value.trim(),
        url: row.querySelector('.blog-refs-url').value.trim()
      };
    }).filter(function (r) { return r.title || r.url; });
  }

  function clearRows() { rowsEl.innerHTML = ''; }

  function setRows(list) {
    clearRows();
    list.forEach(function (r) { addRow(r.title, r.url, false); });
  }

  function say(msg) {
    if (statusEl) statusEl.textContent = msg;
  }

  function fire(el) { el.dispatchEvent(new Event('input', { bubbles: true })); }

  // ---------- Publish: put the rows into the body (capture phase, so it runs before admin.js reads the body) ----------
  document.addEventListener('click', function (e) {
    var btn = e.target && e.target.closest ? e.target.closest('#blog-post-btn') : null;
    if (!btn) return;
    var rows = readRows();
    for (var i = 0; i < rows.length; i++) {
      if (rows[i].url && !/^https?:\/\/\S+$/i.test(rows[i].url)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        say('Reference ' + (i + 1) + ': the link must start with http:// or https://');
        rows[i].el.querySelector('.blog-refs-url').focus();
        return;
      }
    }
    if (!rows.length) return;                         // nothing typed in the block: leave the body exactly as it is
    var s = splitRefs(body.value);
    var all = rows.map(function (r) { return { title: r.title, url: r.url }; });
    if (s.found) {                                    // a hand-typed References section: keep it, no duplicates
      parseRefs(s.refs).forEach(function (x) {
        var dup = all.some(function (y) { return (x.url && y.url === x.url) || (!x.url && y.title === x.title); });
        if (!dup) all.push(x);
      });
    }
    var main = (s.before.replace(/\s+$/, '') + (s.after ? '\n\n' + s.after : ''));
    body.value = main + '\n\n## References\n\n' + serialize(all);
    fire(body);
    // after a successful publish admin.js empties the form: empty the rows too
    var tries = 0;
    var timer = setInterval(function () {
      tries++;
      if (!body.value.trim()) { clearRows(); clearInterval(timer); }
      else if (tries > 40) clearInterval(timer);
    }, 400);
  }, true);

  // ---------- Edit: move the body's References section into the rows ----------
  document.addEventListener('click', function (e) {
    var t = e.target && e.target.closest ? e.target.closest('#blog-posts-table-body button') : null;
    if (!t || !/edit/i.test(t.textContent || '')) return;
    var snapshot = body.value, tries = 0;
    var timer = setInterval(function () {
      tries++;
      if (body.value !== snapshot || tries > 25) {
        clearInterval(timer);
        var s = splitRefs(body.value);
        if (s.found) {
          setRows(parseRefs(s.refs));
          body.value = (s.before.replace(/\s+$/, '') + (s.after ? '\n\n' + s.after : ''));
          fire(body);
        } else {
          clearRows();
        }
      }
    }, 150);
  }, true);

  var cancel = document.getElementById('blog-cancel-edit-btn');
  if (cancel) cancel.addEventListener('click', function () { setTimeout(clearRows, 50); });

  buildBlock();
})();
