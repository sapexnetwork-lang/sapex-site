/*
 * blog-pdf.js
 * Adds the "Download PDF" behavior to the button rendered on every
 * blog/<slug>.html page (see Social_bot.py's _render_post_page). The
 * button itself is always visible and always clickable — the gate lives
 * in what happens on click, not in whether the button shows up:
 *
 *   - Basic / Pro / Premium / Trial (same tiers as the article paywall):
 *     generates a PDF of the article client-side (jsPDF + html2canvas)
 *     and downloads it.
 *   - Free / signed-out: shows a small popover pointing at sign-in or
 *     the pricing page instead of producing a file.
 *
 * Every generated PDF gets, on EVERY page: a SaPEX NEXUS header lockup,
 * a large low-opacity SaPEX logo watermark, and the same AI-predictions
 * disclaimer that's already hardcoded onto the article page itself. This
 * is done as a second pass over the finished PDF (decoratePage, below)
 * rather than baked into the article's HTML before rendering, because the
 * final page count is only known once the content has been laid out.
 *
 * Rendering approach: html2canvas is called directly on an off-screen
 * clone of the article, and the resulting single tall image is sliced into
 * page-sized chunks ourselves (see generatePdf). Earlier this used jsPDF's
 * built-in doc.html() helper instead, which turned out to silently produce
 * a blank/watermark-only PDF whenever the source element was positioned
 * off-screen — its internal cropping math doesn't cope with that combo.
 * Calling html2canvas ourselves sidesteps that bug entirely.
 *
 * Depends on:
 *   - jsPDF + html2canvas, loaded via <script> tags before this file.
 *   - window.SAPEX_VIEWER_PLAN, window.SAPEX_VIEWER_LOGGED_IN and
 *     window.SAPEX_SIGN_IN, all published by blog-enhance.js. If that
 *     script hasn't run yet (or failed), these default to
 *     free/signed-out — never to "let a free visitor through".
 */
(function () {
    const PAID_TIERS = ['basic', 'pro', 'premium', 'trial'];
    const LOGO_URL = '/Assets/sapex-icon.png';
    const BRAND_TEXT = 'SaPEX NEXUS';
    const DISCLAIMER_TEXT = 'About this article: the reporting is drawn from the named sources listed under References. Sections that look ahead, such as outlooks, trajectories and probabilities, are estimates by SaPEX_001 Alpha Model. They are forecasts, not facts, and can be wrong. Nothing here is financial, investment, or legal advice. For educational purposes only.';

    let logoDataUrlPromise = null;
    function loadLogo() {
        if (!logoDataUrlPromise) {
            logoDataUrlPromise = fetch(LOGO_URL)
                .then((r) => {
                    if (!r.ok) throw new Error('logo fetch failed: ' + r.status);
                    return r.blob();
                })
                .then((blob) => new Promise((resolve, reject) => {
                    const reader = new FileReader();
                    reader.onload = () => resolve(reader.result);
                    reader.onerror = reject;
                    reader.readAsDataURL(blob);
                }))
                .catch((e) => {
                    // Non-fatal — the PDF still generates, just without the
                    // header icon / watermark image.
                    console.warn('blog-pdf.js: could not load logo, PDF will skip the watermark.', e);
                    return null;
                });
        }
        return logoDataUrlPromise;
    }

    // blog-enhance.js sets these after its own async Supabase auth/plan
    // check finishes. Same 2.5s fallback window blog-ads.js already uses
    // for the same globals, so a slow lookup blocks the export rather than
    // silently treating a free visitor as paid.
    function waitForPlan() {
        return new Promise((resolve) => {
            const start = Date.now();
            (function poll() {
                if (typeof window.SAPEX_VIEWER_PLAN !== 'undefined' || Date.now() - start > 2500) {
                    resolve({
                        plan: window.SAPEX_VIEWER_PLAN || 'free',
                        loggedIn: !!window.SAPEX_VIEWER_LOGGED_IN,
                    });
                } else {
                    setTimeout(poll, 100);
                }
            })();
        });
    }

    function closePopover() {
        const existing = document.getElementById('blog-pdf-popover');
        if (existing) existing.remove();
    }

    function showUpsellPopover(anchorBtn, loggedIn) {
        closePopover();
        const pop = document.createElement('div');
        pop.id = 'blog-pdf-popover';
        pop.className = 'blog-pdf-popover';
        const ctaHtml = loggedIn
            ? '<a href="../app.html#pricing" class="blog-pdf-popover__btn">Upgrade <i class="fa-solid fa-crown"></i></a>'
            : '<button type="button" class="blog-pdf-popover__btn" id="blog-pdf-popover-signin">Sign In <i class="fa-solid fa-arrow-right"></i></button>';
        pop.innerHTML = '<p>PDF export is available for Basic, Pro, Premium, and Trial members.</p>' + ctaHtml;
        anchorBtn.insertAdjacentElement('afterend', pop);

        const signinBtn = pop.querySelector('#blog-pdf-popover-signin');
        if (signinBtn) {
            signinBtn.addEventListener('click', function () {
                if (typeof window.SAPEX_SIGN_IN === 'function') window.SAPEX_SIGN_IN();
            });
        }
        // Dismiss on outside click. Deferred one tick so the click that
        // opened the popover doesn't immediately close it.
        setTimeout(function () {
            document.addEventListener('click', function onDocClick(e) {
                if (!pop.contains(e.target) && e.target !== anchorBtn) {
                    closePopover();
                    document.removeEventListener('click', onDocClick);
                }
            });
        }, 0);
    }

    // Stamps the header, watermark and disclaimer onto whichever page of
    // `doc` is currently selected (doc.setPage must be called first).
    // Drawn AFTER the article content, so opacity is kept low enough that
    // the watermark reads as background rather than covering the text.
    function decoratePage(doc, logo, pageWidth, pageHeight) {
        // Header lockup
        if (logo) {
            try { doc.addImage(logo, 'PNG', 40, 24, 26, 26); } catch (e) { /* skip image, keep going */ }
        }
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(13);
        doc.setTextColor(20, 24, 32);
        doc.text(BRAND_TEXT, logo ? 74 : 40, 42);
        doc.setDrawColor(220, 224, 230);
        doc.line(40, 58, pageWidth - 40, 58);

        // Big centered watermark
        if (logo) {
            const size = Math.min(pageWidth, pageHeight) * 0.55;
            try {
                doc.saveGraphicsState();
                doc.setGState(new doc.GState({ opacity: 0.06 }));
                doc.addImage(logo, 'PNG', (pageWidth - size) / 2, (pageHeight - size) / 2, size, size);
                doc.restoreGraphicsState();
            } catch (e) { /* skip watermark, keep going */ }
        }

        // Disclaimer footer, repeated on every page
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(7);
        doc.setTextColor(120, 128, 140);
        const lines = doc.splitTextToSize(DISCLAIMER_TEXT, pageWidth - 80);
        doc.text(lines, 40, pageHeight - 22 - (lines.length - 1) * 8);
    }

    // Builds an off-DOM copy of the article (title, meta, hero image, body,
    // references) for html2canvas to rasterize. Reaching this function
    // already required an active paid plan (see the click handler below),
    // so the clone is always unlocked regardless of this visitor's own
    // on-page paywall state — there's nothing left to gate at this point.
    function buildPrintClone() {
        const article = document.querySelector('.blog-post');
        const title = article ? article.querySelector('h1') : null;
        const meta = article ? article.querySelector('.blog-card__meta') : null;
        const hero = document.querySelector('.blog-post__hero');
        const body = document.querySelector('.blog-post__body');
        const references = document.querySelector('.blog-post__references');
        if (!body) return null;

        const wrap = document.createElement('div');
        wrap.style.cssText = 'width:680px; padding:0; font-family:Georgia,serif; color:#1a1f28; background:#ffffff; box-sizing:border-box;';

        if (title) {
            const h1 = title.cloneNode(true);
            h1.style.cssText = 'font-size:24px; line-height:1.3; margin:0 0 8px; color:#101418;';
            wrap.appendChild(h1);
        }
        if (meta) {
            const m = meta.cloneNode(true);
            m.style.cssText = 'font-size:11px; color:#6b7280; margin:0 0 20px; display:flex; gap:10px; flex-wrap:wrap;';
            wrap.appendChild(m);
        }
        if (hero) {
            const img = hero.cloneNode(true);
            img.loading = 'eager';
            img.crossOrigin = 'anonymous';
            img.style.cssText = 'display:block; width:100%; max-height:320px; object-fit:cover; border-radius:8px; margin:0 0 20px;';
            wrap.appendChild(img);
        }

        const bodyClone = body.cloneNode(true);
        bodyClone.classList.add('paywall-unlocked');
        bodyClone.style.cssText = 'font-size:13px; line-height:1.7; color:#232a35;';
        bodyClone.querySelectorAll('img').forEach(function (img) {
            img.loading = 'eager';
            img.crossOrigin = 'anonymous';
            img.style.maxWidth = '100%';
        });
        wrap.appendChild(bodyClone);

        if (references) {
            const refClone = references.cloneNode(true);
            refClone.style.cssText = 'margin-top:28px; padding-top:16px; border-top:1px solid #d8dde3; color:#5b6472; font-size:11px; line-height:1.6;';
            refClone.querySelectorAll('a').forEach(function (a) { a.style.color = '#1d4ed8'; });
            wrap.appendChild(refClone);
        }

        return wrap;
    }

    // html2canvas snapshots whatever is currently painted, so a hero image
    // or in-body image that hasn't finished loading yet just becomes blank
    // space in the PDF rather than an error. This waits for every <img> in
    // the clone (up to 4s total) before the snapshot is taken.
    function waitForImages(container) {
        const imgs = Array.prototype.slice.call(container.querySelectorAll('img'));
        if (!imgs.length) return Promise.resolve();
        return Promise.race([
            Promise.all(imgs.map(function (img) {
                if (img.complete && img.naturalWidth > 0) return Promise.resolve();
                return new Promise(function (resolve) {
                    img.addEventListener('load', resolve, { once: true });
                    img.addEventListener('error', resolve, { once: true });
                });
            })),
            new Promise(function (resolve) { setTimeout(resolve, 4000); }),
        ]);
    }

    function generatePdf(btn) {
        const jspdfNs = window.jspdf;
        if (!jspdfNs || !jspdfNs.jsPDF || typeof window.html2canvas === 'undefined') {
            console.warn('blog-pdf.js: jsPDF/html2canvas failed to load, cannot generate PDF.');
            btn.disabled = false;
            return;
        }
        const { jsPDF } = jspdfNs;

        const clone = buildPrintClone();
        if (!clone) {
            btn.disabled = false;
            return;
        }

        const originalLabel = btn.innerHTML;
        btn.disabled = true;
        btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Preparing…';

        // Rendered off-screen with plain position:absolute, appended
        // directly to <body> — NOT wrapped in any zero-size/overflow:hidden
        // container, and NOT captured via jsPDF's own doc.html() helper.
        // That combination (position:fixed + jsPDF's built-in HTML
        // renderer) is what produced the blank/watermark-only PDF: jsPDF's
        // internal cropping math gets confused by off-screen fixed
        // elements. Calling html2canvas directly on a plain absolutely
        // positioned element and slicing the resulting image ourselves
        // avoids that bug entirely.
        clone.style.position = 'absolute';
        clone.style.top = '0';
        clone.style.left = '-10000px';
        document.body.appendChild(clone);

        function cleanup() {
            if (clone.parentNode) document.body.removeChild(clone);
            btn.disabled = false;
            btn.innerHTML = originalLabel;
        }

        Promise.all([loadLogo(), waitForImages(clone)])
            .then(function (results) {
                const logo = results[0];
                return window.html2canvas(clone, {
                    scale: 2,
                    useCORS: true,
                    backgroundColor: '#ffffff',
                }).then(function (canvas) { return { logo: logo, canvas: canvas }; });
            })
            .then(function (result) {
                const logo = result.logo;
                const canvas = result.canvas;
                if (!canvas.width || !canvas.height) {
                    throw new Error('html2canvas produced an empty canvas');
                }

                const doc = new jsPDF({ unit: 'pt', format: 'a4' });
                const pageWidth = doc.internal.pageSize.getWidth();
                const pageHeight = doc.internal.pageSize.getHeight();
                const marginX = 40, marginTop = 70, marginBottom = 60;
                const contentWidthPt = pageWidth - marginX * 2;
                const pxToPt = contentWidthPt / canvas.width;
                const pageContentHeightPx = (pageHeight - marginTop - marginBottom) / pxToPt;

                const sliceCanvas = document.createElement('canvas');
                sliceCanvas.width = canvas.width;
                const ctx = sliceCanvas.getContext('2d');

                let renderedPx = 0;
                let isFirstPage = true;
                while (renderedPx < canvas.height) {
                    const sliceHeightPx = Math.min(pageContentHeightPx, canvas.height - renderedPx);
                    sliceCanvas.height = sliceHeightPx;
                    ctx.clearRect(0, 0, sliceCanvas.width, sliceCanvas.height);
                    ctx.drawImage(
                        canvas,
                        0, renderedPx, canvas.width, sliceHeightPx,
                        0, 0, canvas.width, sliceHeightPx
                    );
                    if (!isFirstPage) doc.addPage();
                    doc.addImage(sliceCanvas.toDataURL('image/png'), 'PNG', marginX, marginTop, contentWidthPt, sliceHeightPx * pxToPt);
                    renderedPx += sliceHeightPx;
                    isFirstPage = false;
                }

                const pageCount = doc.internal.getNumberOfPages();
                for (let i = 1; i <= pageCount; i++) {
                    doc.setPage(i);
                    decoratePage(doc, logo, pageWidth, pageHeight);
                }
                const slug = btn.dataset.slug || 'article';
                doc.save('sapex-nexus-' + slug + '.pdf');
            })
            .catch(function (e) {
                console.warn('blog-pdf.js: PDF generation failed.', e);
            })
            .finally(cleanup);
    }

    function run() {
        const btn = document.getElementById('blog-pdf-btn');
        if (!btn) return;
        btn.addEventListener('click', function () {
            closePopover();
            waitForPlan().then(function (state) {
                if (PAID_TIERS.includes(state.plan)) {
                    generatePdf(btn);
                } else {
                    showUpsellPopover(btn, state.loggedIn);
                }
            });
        });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', run);
    } else {
        run();
    }
})();