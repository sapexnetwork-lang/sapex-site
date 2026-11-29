/* blog-cinema.js (v2): row arrows + hover preview for the reels on blog.html.
   No data, no network except the small reel clip, which is fetched only when a visitor hovers a reel. */
(function () {
  'use strict';

  // ---- row arrows
  document.addEventListener('click', function (e) {
    var btn = e.target.closest ? e.target.closest('[data-bcx-scroll]') : null;
    if (!btn) return;
    var row = btn.closest('.bcx-row');
    var sc = row && row.querySelector('.bcx-row__sc');
    if (!sc) return;
    var dir = parseInt(btn.getAttribute('data-bcx-scroll'), 10) || 1;
    var reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    sc.scrollBy({ left: dir * Math.round(sc.clientWidth * 0.85), behavior: reduce ? 'auto' : 'smooth' });
  });

  // ---- reels: play the clip (max 10 s, muted) while the pointer is over the card; a click still opens the reel.
  var mq = function (q) { return window.matchMedia && window.matchMedia(q).matches; };
  if (!mq('(hover: hover) and (pointer: fine)') || mq('(prefers-reduced-motion: reduce)')) return;

  var MAX_MS = 10000;

  function stop(card) {
    clearTimeout(card._bcxT);
    var v = card.querySelector('.bcx-reel__v');
    if (v) { try { v.pause(); } catch (err) { /* ignore */ } }
    card.classList.remove('is-playing');
  }

  function start(card) {
    var v = card.querySelector('.bcx-reel__v');
    if (!v) return;
    if (!v.getAttribute('src')) v.setAttribute('src', v.getAttribute('data-src'));
    try { v.currentTime = 0; } catch (err) { /* not loaded yet */ }
    var p = v.play();
    if (p && p.then) {
      p.then(function () { card.classList.add('is-playing'); }).catch(function () { stop(card); });
    } else {
      card.classList.add('is-playing');
    }
    clearTimeout(card._bcxT);
    card._bcxT = setTimeout(function () { stop(card); }, MAX_MS);
    v.onended = function () { stop(card); };
  }

  function cardOf(node) { return node && node.closest ? node.closest('.bcx-reel[data-clip]') : null; }

  document.addEventListener('mouseover', function (e) {
    var c = cardOf(e.target);
    if (c && !c.contains(e.relatedTarget)) start(c);
  });
  document.addEventListener('mouseout', function (e) {
    var c = cardOf(e.target);
    if (c && !c.contains(e.relatedTarget)) stop(c);
  });
  document.addEventListener('focusin', function (e) { var c = cardOf(e.target); if (c) start(c); });
  document.addEventListener('focusout', function (e) { var c = cardOf(e.target); if (c) stop(c); });
})();
