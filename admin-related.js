/* admin-related.js: "Related pages" rows for the Blog "Add a Post" form in admin.html.
 *
 * Loaded AFTER admin.js and admin-refs.js. It does not change admin.js. It adds a "Related pages" block under the
 * References block. On Publish it writes the rows into the body as a "## Related pages" section, one row per paragraph
 * as "Label | /path-or-https-link". Social_bot.py turns that section into the "Explore on SaPEX NEXUS" strip on the
 * article page (shown to every visitor, free or paid) and removes it from the article text.
 * When a post is opened with Edit, its "## Related pages" section is moved out of the body into the rows.
 * Safe to remove: without this file the form works as before.
 */
(function () {
  'use strict';

  var body = document.getElementById('blog-form-body');
  var postBtn = document.getElementById('blog-post-btn');
  if (!body || !postBtn) return;
  var statusEl = document.getElementById('blog-form-status');
  var rowsEl;

  var PRESETS = [
    ['Conflict map (live map)', '/conflict_map.html'],
    ['Conflict map (about)', '/conflict-map.html'],
    ['Track record', '/track-record.html'],
    ['AI trading signals', '/ai-trading-signals.html'],
    ['Geopolitical risk AI', '/geopolitical-risk-ai.html'],
    ['Market size AI', '/market-size-ai.html'],
    ['Digital assets AI', '/digital-assets-ai.html'],
    ['Economic calendar', '/economic-calendar.html'],
    ['Event forecasts', '/event-forecasts.html'],
    ['Prediction Arena', '/prediction-arena.html'],
    ['Wanted list', '/wanted-list.html'],
    ['How we measure (methodology)', '/methodology.html']
  ];

  // ---------- parsing helpers ----------
  function splitSection(text) {
    var lines = String(text || '').split('\n');
    var start = -1, i;
    for (i = 0; i < lines.length; i++) {
      if (/^##[ \t]+Related pages[ \t]*$/i.test(lines[i])) { start = i; break; }
    }
    if (start < 0) return { found: false, before: String(text || ''), rows: '', after: '' };
    var end = lines.length;
    for (i = start + 1; i < lines.length; i++) {
      if (/^##[ \t]+/.test(lines[i])) { end = i; break; }
    }
    return {
      found: true,
      before: lines.slice(0, start).join('\n'),
      rows: lines.slice(start + 1, end).join('\n'),
      after: lines.slice(end).join('\n')
    };
  }

  function parseRows(text) {
    var out = [];
    String(text || '').trim().split(/\n\s*\n/).forEach(function (para) {
      para = para.replace(/\s*\n\s*/g, ' ').trim();
      if (!para) return;
      var k = para.lastIndexOf(' | ');
      if (k > 0) out.push({ label: para.slice(0, k).trim(), url: para.slice(k + 3).trim() });
      else out.push({ label: '', url: para });
    });
    return out;
  }

  function serialize(rows) {
    return rows.map(function (r) {
      return r.label.replace(/\s\|\s/g, ' - ') + ' | ' + r.url;
    }).join('\n\n');
  }

  function validUrl(u) { return /^\/(?!\/)[A-Za-z0-9_\-\/\.\?=&#%]*$/.test(u) || /^https?:\/\/\S+$/i.test(u); }

  // ---------- UI ----------
  function buildBlock() {
    var block = document.createElement('div');
    block.id = 'blog-related-block';
    block.style.marginTop = '14px';
    var label = document.createElement('label');
    label.className = 'ad-field-label';
    label.textContent = 'Related pages (optional)';
    var hint = document.createElement('p');
    hint.className = 'tab-hint';
    hint.style.margin = '0 0 8px';
    hint.textContent = 'Pick a SaPEX page (conflict map, track record, ...) or add another article. They appear as buttons near the top of the article, for every visitor. For another article, use its address such as /blog/your-article.html.';
    var pick = document.createElement('select');
    pick.id = 'blog-related-preset';
    pick.className = 'input-field';
    pick.style.cssText = 'width:auto;max-width:100%;margin-bottom:8px;';
    var first = document.createElement('option');
    first.value = '';
    first.textContent = 'Add a SaPEX page...';
    pick.appendChild(first);
    PRESETS.forEach(function (p, i) {
      var o = document.createElement('option');
      o.value = String(i);
      o.textContent = p[0];
      pick.appendChild(o);
    });
    pick.addEventListener('change', function () {
      if (pick.value === '') return;
      var p = PRESETS[parseInt(pick.value, 10)];
      var dup = readRows().some(function (r) { return r.url === p[1]; });
      if (!dup) addRow(p[0], p[1], false);
      pick.value = '';
    });
    rowsEl = document.createElement('div');
    rowsEl.id = 'blog-related-rows';
    var add = document.createElement('button');
    add.type = 'button';
    add.id = 'blog-related-add';
    add.className = 'btn-ghost-small';
    add.style.cssText = 'width:auto;margin-top:6px;';
    add.textContent = '+ Add article or other link';
    add.addEventListener('click', function () { addRow('', '', true); });
    block.appendChild(label);
    block.appendChild(hint);
    block.appendChild(pick);
    block.appendChild(rowsEl);
    block.appendChild(add);
    var anchor = document.getElementById('blog-refs-block') || body;
    anchor.insertAdjacentElement('afterend', block);
  }

  function addRow(label, url, focus) {
    var row = document.createElement('div');
    row.className = 'blog-related-row';
    row.style.cssText = 'display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:8px;';
    var t = document.createElement('input');
    t.type = 'text';
    t.className = 'input-field blog-related-label';
    t.style.cssText = 'flex:1 1 240px;min-width:0;';
    t.placeholder = 'Button text, e.g. Conflict map';
    t.maxLength = 60;
    t.setAttribute('aria-label', 'Related page name');
    t.value = label || '';
    var u = document.createElement('input');
    u.type = 'text';
    u.className = 'input-field blog-related-url';
    u.style.cssText = 'flex:1 1 260px;min-width:0;';
    u.placeholder = '/conflict_map.html or https://...';
    u.setAttribute('aria-label', 'Related page address');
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
    return Array.prototype.map.call(rowsEl.querySelectorAll('.blog-related-row'), function (row) {
      return {
        el: row,
        label: row.querySelector('.blog-related-label').value.trim(),
        url: row.querySelector('.blog-related-url').value.trim()
      };
    }).filter(function (r) { return r.label || r.url; });
  }

  function clearRows() { rowsEl.innerHTML = ''; }
  function setRows(list) { clearRows(); list.forEach(function (r) { addRow(r.label, r.url, false); }); }
  function say(msg) { if (statusEl) statusEl.textContent = msg; }
  function fire(el) { el.dispatchEvent(new Event('input', { bubbles: true })); }

  // ---------- Publish: write the rows into the body, before the References section ----------
  document.addEventListener('click', function (e) {
    var btn = e.target && e.target.closest ? e.target.closest('#blog-post-btn') : null;
    if (!btn) return;
    var rows = readRows();
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i];
      if (!r.url || !validUrl(r.url)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        say('Related page ' + (i + 1) + ': the address must start with / (a page on this site) or https://');
        r.el.querySelector('.blog-related-url').focus();
        return;
      }
      if (!r.label) {
        e.preventDefault();
        e.stopImmediatePropagation();
        say('Related page ' + (i + 1) + ': add the button text');
        r.el.querySelector('.blog-related-label').focus();
        return;
      }
    }
    if (!rows.length) return;                       // nothing in the block: leave the body exactly as it is
    var s = splitSection(body.value);
    var all = rows.map(function (r) { return { label: r.label, url: r.url }; });
    if (s.found) {                                  // a hand-typed Related pages section: keep it, no duplicates
      parseRows(s.rows).forEach(function (x) {
        var dup = all.some(function (y) { return y.url === x.url; });
        if (!dup && x.url) all.push({ label: x.label || x.url, url: x.url });
      });
    }
    var main = (s.before.replace(/\s+$/, '') + (s.after ? '\n\n' + s.after : ''));
    var section = '## Related pages\n\n' + serialize(all);
    // keep "## References" last: insert before it when it is already in the body
    var m = main.match(/\n##[ \t]+References[ \t]*(\n|$)/i);
    if (m) {
      var at = m.index + 1;
      body.value = main.slice(0, at).replace(/\s+$/, '') + '\n\n' + section + '\n\n' + main.slice(at);
    } else {
      body.value = main + '\n\n' + section;
    }
    fire(body);
    var tries = 0;
    var timer = setInterval(function () {
      tries++;
      if (!body.value.trim()) { clearRows(); clearInterval(timer); }
      else if (tries > 40) clearInterval(timer);
    }, 400);
  }, true);

  // ---------- Edit: move the body's Related pages section into the rows ----------
  document.addEventListener('click', function (e) {
    var t = e.target && e.target.closest ? e.target.closest('#blog-posts-table-body button') : null;
    if (!t || !/edit/i.test(t.textContent || '')) return;
    var snapshot = body.value, tries = 0;
    var timer = setInterval(function () {
      tries++;
      if (body.value !== snapshot || tries > 25) {
        clearInterval(timer);
        var s = splitSection(body.value);
        if (s.found) {
          setRows(parseRows(s.rows));
          body.value = (s.before.replace(/\s+$/, '') + (s.after ? '\n\n' + s.after : ''));
          fire(body);
        } else {
          clearRows();
        }
      }
    }, 200);
  }, true);

  var cancel = document.getElementById('blog-cancel-edit-btn');
  if (cancel) cancel.addEventListener('click', function () { setTimeout(clearRows, 50); });

  buildBlock();
})();
