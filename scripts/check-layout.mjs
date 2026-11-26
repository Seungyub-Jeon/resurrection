#!/usr/bin/env node
/*
 * Overflow guard ("넘침 방지 규칙", docs/DESIGN.md). Loads every surface in headless Chrome with NORMAL and
 * ADVERSARIAL fake data (unbroken 400-char names, long Korean sentences, 40-line prompts, 12 sessions,
 * emoji / RTL / CJK mixes, "100일" ages, 100-hour videos, 9 prompts, hostile usage) and ZERO data, at
 * seven viewport sizes, in both themes, and asserts:
 *   a. the page never scrolls and the frame lies inside the viewport
 *   b. every rz-1line is one line, every rz-2line at most two
 *   c. nothing sticks out of its parent cell or the frame (rz-scroll areas excepted)
 *   d. masthead and control band keep exactly the same boxes with normal and adversarial data
 *   e. every control is >= 44 px and controls do not overlap (cells sharing a rule excepted)
 *   f. every text node sits under rz-1line / rz-2line / rz-scroll
 *   q. Agents session band: cell widths are whole pixels, every rule of the second row (터미널로 이동 | 사진) sits at
 *      the x of a rule of the first row, both rows end at the same x; checked again with 1, 3, 5 and 8 prompts
 *   k. Settings: the 자리 비움 line says what away mode does under the Mac's tabletApprove (off / away-only / on)
 *   p. 사진 보내기: the control band keeps exactly the same boxes before, during ("uploading", a real
 *      pick through the file input, held by the fixture route) and after ("photo sent") an upload;
 *      the cell shows progress, the hero shows the "보낸 사진" line afterwards
 *
 *   npm run build && node scripts/check-layout.mjs [--quick]     (needs Google Chrome; skips with a message if missing)
 */
import { existsSync } from 'node:fs';
import { attachFakeVideo, CHROME, launchChrome, openTablet, sampleJpegFile, setQuery, setTheme, sleep, startFixtureServer } from './ui-fixtures.mjs';

if (!existsSync(CHROME)) {
  console.log(`check:layout 건너뜀: Chrome을 찾지 못했습니다 (${CHROME}). CHROME_BIN으로 경로를 지정할 수 있습니다.`);
  process.exit(0);
}
const quick = process.argv.includes('--quick');
const SIZES = quick ? [[1024, 768], [768, 1024], [375, 667]] : [[1024, 768], [768, 1024], [1366, 1024], [1280, 800], [800, 1280], [667, 375], [375, 667]];
const onlySizes = (process.argv.find((a) => a.startsWith('--sizes=')) || '').slice(8);
const SIZES_ARG = onlySizes ? onlySizes.split(',').map((x) => x.split('x').map(Number)) : null;
const THEMES = quick ? ['light'] : ['light', 'dark'];

const PAGE = `(function(){
  var out={fail:[],boxes:{mast:[],band:[]},controls:0,minCtl:9999};
  var vw=window.innerWidth,vh=window.innerHeight,de=document.documentElement;
  function nm(e){return (e.className&&typeof e.className==='string'?'.'+e.className.trim().split(/\\s+/).slice(0,3).join('.'):e.tagName)+' "'+(e.textContent||'').replace(/\\s+/g,' ').slice(0,16)+'"';}
  function vis(e){var r=e.getBoundingClientRect();if(r.width<=0||r.height<=0)return false;for(var n=e;n&&n.nodeType===1;n=n.parentNode){var c=getComputedStyle(n);if(c.display==='none'||c.visibility==='hidden')return false;}return true;}
  function inScroll(e){for(var n=e;n&&n.nodeType===1;n=n.parentNode){if(n.classList&&n.classList.contains('rz-scroll'))return true;}return false;}
  var frame=document.querySelector('.rz-frame');
  // a
  if(de.scrollWidth>vw+1)out.fail.push('a: document wider than viewport '+de.scrollWidth+'>'+vw);
  if(de.scrollHeight>vh+1)out.fail.push('a: document taller than viewport '+de.scrollHeight+'>'+vh);
  var fr=frame.getBoundingClientRect();
  if(fr.right>vw+0.5||fr.bottom>vh+0.5||fr.left<-0.5||fr.top<-0.5)out.fail.push('a: frame outside viewport '+JSON.stringify([fr.left,fr.top,fr.right,fr.bottom]));
  var mast=document.querySelector('.rz-mast'),mr=mast.getBoundingClientRect();
  var inner=frame.getBoundingClientRect();
  var cells=mast.querySelectorAll('.rz-brand,.rz-navcell,.rz-clock,.rz-ucell');
  for(var i=0;i<cells.length;i++){var r=cells[i].getBoundingClientRect();out.boxes.mast.push([Math.round(r.left*2)/2,Math.round(r.top*2)/2,Math.round(r.width*2)/2,Math.round(r.height*2)/2]);if(r.right>inner.right-2.5)out.fail.push('a: masthead cell beyond frame inner edge '+nm(cells[i])+' '+r.right+' > '+(inner.right-3));}
  // band
  var bands=document.querySelectorAll('.ag-band,.wt-band');
  for(var b=0;b<bands.length;b++){if(!vis(bands[b]))continue;var br=bands[b].getBoundingClientRect();out.boxes.band.push([br.left,br.top,br.width,br.height]);var cs=bands[b].querySelectorAll('.ag-brow,.wt-brow');for(var c=0;c<cs.length;c++){if(!vis(cs[c]))continue;var cr=cs[c].getBoundingClientRect();out.boxes.band.push([cr.left,cr.top,cr.width,cr.height]);}var bc=bands[b].querySelectorAll('.ag-cell,.wt-btn,.wt-cell');for(var k=0;k<bc.length;k++){if(!vis(bc[k]))continue;var kr=bc[k].getBoundingClientRect();out.boxes.band.push([kr.left,kr.top,kr.width,kr.height]);}}
  // b
  function lines(e){var rg=document.createRange();rg.selectNodeContents(e);var rs=rg.getClientRects(),t={};for(var q=0;q<rs.length;q++){if(rs[q].width>0)t[Math.round(rs[q].top/2)]=1;}return Object.keys(t).length;}
  var one=document.querySelectorAll('.rz-1line');
  for(var o=0;o<one.length;o++){if(!vis(one[o]))continue;var ln=lines(one[o]);if(ln>1)out.fail.push('b: rz-1line wraps '+nm(one[o]));if(one[o].scrollHeight>one[o].clientHeight+1)out.fail.push('b: rz-1line clipped vertically '+nm(one[o])+' '+one[o].scrollHeight+'>'+one[o].clientHeight);}
  var two=document.querySelectorAll('.rz-2line');
  for(var w=0;w<two.length;w++){if(!vis(two[w]))continue;var h2=two[w].getBoundingClientRect().height,fs=parseFloat(getComputedStyle(two[w]).fontSize);if(h2>fs*2.6+8)out.fail.push('b: rz-2line too tall '+nm(two[w])+' '+h2);}
  // c
  var all=document.querySelectorAll('.rz-root *');
  for(var a=0;a<all.length;a++){var e=all[a];if(!vis(e)||inScroll(e))continue;if(e.closest&&(e.closest('.wt-dial')||e.closest('.rz-dimmer')))continue;var er=e.getBoundingClientRect();
    if(er.right>inner.right+1||er.bottom>inner.bottom+1||er.left<inner.left-1||er.top<inner.top-1){out.fail.push('c: outside frame '+nm(e));continue;}
    var p=e.parentNode;if(!p||p.nodeType!==1||p===frame||getComputedStyle(e).position==='absolute')continue;var pr=p.getBoundingClientRect();if(pr.width<=0)continue;
    if(er.right>pr.right+1.5||er.left<pr.left-1.5||er.bottom>pr.bottom+1.5||er.top<pr.top-1.5)out.fail.push('c: outside parent cell '+nm(e)+' in '+nm(p));}
  // g: the state cell of an index row is ONE line: glyph+word and age share a baseline row
  var sts=document.querySelectorAll('.ag-state');for(var s=0;s<sts.length;s++){if(!vis(sts[s]))continue;var kids=sts[s].children;if(kids.length>1){var t0=kids[0].getBoundingClientRect().top;for(var kk=1;kk<kids.length;kk++){if(Math.abs(kids[kk].getBoundingClientRect().top-t0)>3){out.fail.push('g: state cell breaks into several lines '+nm(sts[s]));break;}}}}
  // h: no collapsed cell that still draws a border (a rule would be doubled)
  var col=document.querySelectorAll('.rz-root *');for(var cc=0;cc<col.length;cc++){var ce=col[cc];var cr=ce.getBoundingClientRect();if(cr.width>=4&&cr.height>=4)continue;if(!ce.getClientRects().length)continue;var cst=getComputedStyle(ce);if(cst.display==='none'||cst.visibility==='hidden')continue;if(ce.closest&&(ce.closest('.wt-dial')||ce.closest('.rz-dimmer')))continue;var bw=parseFloat(cst.borderLeftWidth)+parseFloat(cst.borderRightWidth)+parseFloat(cst.borderTopWidth)+parseFloat(cst.borderBottomWidth);if(bw>0&&(cr.width>0||cr.height>0||cst.position!=='absolute'))out.fail.push('h: collapsed cell with border '+nm(ce)+' '+Math.round(cr.width)+'x'+Math.round(cr.height));}
  // i: Ambient sits on ONE 4-column grid: every cell edge of every row is a multiple of col (+-0.6px), the last row ends inside the frame
  var amb=document.querySelector('.amb');if(amb&&vis(amb)){var ar=amb.getBoundingClientRect();var col=Math.floor(ar.width/4);var cells=amb.querySelectorAll('.amb-icell,.amb-ucell');var okx=[0,col,2*col,3*col,ar.width];for(var ci=0;ci<cells.length;ci++){var cb=cells[ci].getBoundingClientRect();var xs=[cb.left-ar.left,cb.right-ar.left];for(var xi=0;xi<2;xi++){var hit=false;for(var oi=0;oi<okx.length;oi++)if(Math.abs(xs[xi]-okx[oi])<=0.6)hit=true;if(!hit)out.fail.push('i: ambient cell edge off the 4-column grid '+nm(cells[ci])+' x='+Math.round(xs[xi]*10)/10+' col='+col);}if(cb.bottom>inner.bottom-2.5)out.fail.push('i: ambient row reaches the frame rule '+nm(cells[ci]));}}
  // j: flip-clock cards: whole pixels, inside the clock cell, numerals inside the card, seam at exactly 50 %
  var clk=document.querySelector('.amb-facebox');if(clk&&vis(clk)){var kr=clk.getBoundingClientRect();var fcs=clk.querySelectorAll('.cf-flip-card');for(var fi=0;fi<fcs.length;fi++){var fc=fcs[fi];if(!vis(fc))continue;var fr2=fc.getBoundingClientRect();
    if(Math.abs(fr2.width-Math.round(fr2.width))>0.01||Math.abs(fr2.height-Math.round(fr2.height))>0.01)out.fail.push('j: flip card not whole pixels '+fr2.width+'x'+fr2.height);
    if(fr2.left<kr.left-0.5||fr2.right>kr.right+0.5||fr2.top<kr.top-0.5||fr2.bottom>kr.bottom+0.5)out.fail.push('j: flip card outside the clock cell');
    var sm=fc.querySelector('.cf-flip-seam').getBoundingClientRect();if(Math.abs((sm.top+sm.height/2)-(fr2.top+fr2.height/2))>1)out.fail.push('j: seam not at 50% '+(sm.top+sm.height/2-fr2.top-fr2.height/2));
    var pr=fc.querySelector('.cf-flip-top .cf-flip-pair');if(pr){var prr=pr.getBoundingClientRect();var mL=prr.left-fr2.left,mR=fr2.right-prr.right,mT=prr.top-fr2.top,mB=fr2.bottom-prr.bottom;if(mL<0.1*fr2.width||mR<0.1*fr2.width)out.fail.push('j: numeral pair closer than 10% to the card sides '+Math.round(mL)+'/'+Math.round(mR));if(mT<0.15*fr2.height||mB<0.15*fr2.height)out.fail.push('j: numeral pair closer than 15% to the card top/bottom '+Math.round(mT)+'/'+Math.round(mB));if(Math.abs(mL-mR)>1.5||Math.abs(mT-mB)>1.5)out.fail.push('j: numeral pair not centred '+Math.round(mL-mR)+'/'+Math.round(mT-mB));}
    }
    // three identical cards, >= 5 % side margins, group centred vertically in the cell, AM/PM label clear of the numerals
    var vis3=[].filter.call(fcs,function(x){return vis(x)});
    if(vis3.length===3){var rs3=vis3.map(function(x){return x.getBoundingClientRect()});
      if(rs3.some(function(r){return Math.abs(r.width-rs3[0].width)>0.5||Math.abs(r.height-rs3[0].height)>0.5}))out.fail.push('j: the three flip cards are not identical');
      var gl=Math.min.apply(null,rs3.map(function(r){return r.left}))-kr.left,gr=kr.right-Math.max.apply(null,rs3.map(function(r){return r.right}));
      if(gl<0.05*kr.width-1||gr<0.05*kr.width-1)out.fail.push('j: flip group closer than 5% to the cell sides '+Math.round(gl)+'/'+Math.round(gr));
      if(Math.abs(gl-gr)>1.5)out.fail.push('j: flip group not centred horizontally');
      var gt=Math.min.apply(null,rs3.map(function(r){return r.top}))-kr.top,gb=kr.bottom-Math.max.apply(null,rs3.map(function(r){return r.bottom}));
      if(Math.abs(gt-gb)>1.5)out.fail.push('j: flip group not centred vertically '+Math.round(gt)+'/'+Math.round(gb));
      var lab=vis3[0].querySelector('.cf-flip-ampm'),pr0=vis3[0].querySelector('.cf-flip-top .cf-flip-pair');
      if(lab&&pr0&&getComputedStyle(lab).display!=='none'){var lr=lab.getBoundingClientRect(),pq=pr0.getBoundingClientRect();if(lr.left<rs3[0].left||lr.bottom>rs3[0].bottom||!(lr.top>=pq.bottom-0.5||lr.right<=pq.left+0.5))out.fail.push('j: AM/PM label collides with the numerals or leaves the card');}
    }
  }
  // f
  var walker=document.createTreeWalker(document.querySelector('.rz-root'),NodeFilter.SHOW_TEXT,null,false),tn,seen={};
  while((tn=walker.nextNode())){if(!tn.nodeValue.replace(/\\s+/g,''))continue;var pe=tn.parentNode;if(!vis(pe))continue;var ok=false;var bl=pe;while(bl&&bl.nodeType===1&&getComputedStyle(bl).display==='inline')bl=bl.parentNode;for(var n=bl;n&&n.nodeType===1;n=n.parentNode){var cl=n.classList;if(n===bl){if(cl&&(cl.contains('rz-1line')||cl.contains('rz-2line')||cl.contains('rz-scroll')))ok=true;else if(inScroll(n))ok=true;break;}}if(!ok&&!seen[nm(pe)]){seen[nm(pe)]=1;out.fail.push('f: text without line policy '+nm(pe));}}
  // q: the session band's second row continues the first row's rules (whole-pixel widths, no stray edge)
  var sb=document.querySelectorAll('.ag-bandvar');for(var si=0;si<sb.length;si++){if(!vis(sb[si])||!sb[si].querySelector('.ag-stop'))continue;var br2=[].filter.call(sb[si].children,function(x){return vis(x)});if(br2.length!==2)continue;
    var ed=function(r){var o=[];var ks=[].filter.call(r.children,function(x){return vis(x)});for(var z=1;z<ks.length;z++)o.push(ks[z].getBoundingClientRect().left);o.push(ks.length?ks[ks.length-1].getBoundingClientRect().right:0);return o;};
    var cs2=sb[si].querySelectorAll('.ag-cell');for(var cq=0;cq<cs2.length;cq++){if(!vis(cs2[cq]))continue;var wq=cs2[cq].getBoundingClientRect().width;if(Math.abs(wq-Math.round(wq))>0.01)out.fail.push('q: band cell not whole pixels '+nm(cs2[cq])+' '+wq);}
    var e1=ed(br2[0]),e2=ed(br2[1]);for(var qi=0;qi<e2.length;qi++){var hitq=false;for(var qj=0;qj<e1.length;qj++)if(Math.abs(e2[qi]-e1[qj])<=0.6)hitq=true;if(!hitq)out.fail.push('q: second band row rule at x='+Math.round(e2[qi]*10)/10+' continues no rule of the first row '+JSON.stringify(e1.map(function(v){return Math.round(v*10)/10})));}
    if(Math.abs(e1[e1.length-1]-e2[e2.length-1])>0.6)out.fail.push('q: band rows end at different x '+e1[e1.length-1]+' / '+e2[e2.length-1]);}
  // e
  function sameGrid(a,b){var g='.ag-band,.wt-band,.rz-mast,.ag-ifoot,.wt-ihead,.wt-ihead2,.wt-islot';var x=a.closest(g),y=b.closest(g);if(!!x&&x===y)return true;var z='.ag-hero,.ag-index,.ag-band,.wt-hero,.wt-jogcell,.wt-index,.wt-band,.rz-mast,.rz-alert,.amb-stats,.amb-hero';var p=a.closest(z),q=b.closest(z);return p!==q;}
  var ctl=document.querySelectorAll('[role="button"],[role="radio"]'),list=[];
  for(var t=0;t<ctl.length;t++){var x=ctl[t];if(!vis(x))continue;var xr=x.getBoundingClientRect();var cx=Math.min(vw-1,Math.max(0,xr.left+xr.width/2)),cy=Math.min(vh-1,Math.max(0,xr.top+xr.height/2));var top=document.elementFromPoint(cx,cy);if(!top||!(top===x||x.contains(top)||top.contains(x)))continue;if(xr.bottom<0||xr.top>vh)continue;if(inScroll(x)&&(xr.top<mr.bottom||xr.bottom>vh))continue;list.push({e:x,r:xr});}
  out.controls=list.length;
  for(var m=0;m<list.length;m++){var A=list[m],R=A.r;out.minCtl=Math.min(out.minCtl,R.width,R.height);if(R.width<43.5||R.height<43.5)out.fail.push('e: small '+Math.round(R.width)+'x'+Math.round(R.height)+' '+nm(A.e));
    for(var m2=m+1;m2<list.length;m2++){var B=list[m2];if(A.e.contains(B.e)||B.e.contains(A.e))continue;var S=B.r;var dx=Math.max(R.left-S.right,S.left-R.right),dy=Math.max(R.top-S.bottom,S.top-R.bottom);var dist=(dx>0&&dy>0)?Math.sqrt(dx*dx+dy*dy):Math.max(dx,dy);if(dist<-0.5)out.fail.push('e: overlap '+nm(A.e)+' / '+nm(B.e));else if(dist>4.5&&dist<8&&!sameGrid(A.e,B.e))out.fail.push('e: gap '+Math.round(dist)+'px '+nm(A.e)+' / '+nm(B.e));}}
  return out;
})()`;

const CARDS = `JSON.stringify([].map.call(document.querySelectorAll('.cf-flip-card'),function(c){var r=c.getBoundingClientRect();return [r.left,r.top,r.width,r.height]}))`;
/**
 * Regression: an overlay hold must sit on top of the user's choice. Director says AGENTS (auto), the user
 * chose Ambient by hand; picker confirm / Settings radio must not hand the screen to the director.
 */
async function holdRegression(chrome, fx) {
  const fails = [];
  const surf = () => chrome.eval("(document.querySelector('.rz-surface').className.match(/rz-surface-(\\w+)/)||[])[1]");
  fx.server.director.pin(null);
  await sleep(800);
  await chrome.tapSel('.rz-brand').catch(() => {});
  await sleep(500);
  if ((await surf()) !== 'ambient') { fails.push('h: could not reach Ambient by hand (got ' + (await surf()) + ')'); return fails; }
  const c = await chrome.eval("(function(){var b=document.querySelector('.amb-clock').getBoundingClientRect();return [b.left+b.width/2,b.top+b.height/2]})()");
  await chrome.touch('touchStart', c[0], c[1]); await sleep(1000); await chrome.touch('touchEnd', 0, 0); await sleep(400);
  // the picker covers exactly the clock cell and never extends beyond it
  const geo = await chrome.eval("(function(){var w=document.querySelector('.amb-clockwrap').getBoundingClientRect(),p=document.querySelector('.amb-picker').getBoundingClientRect();return [w.left,w.top,w.right,w.bottom,p.left,p.top,p.right,p.bottom]})()");
  if (Math.abs(geo[0] - geo[4]) > 1 || Math.abs(geo[1] - geo[5]) > 1 || Math.abs(geo[2] - geo[6]) > 1 || Math.abs(geo[3] - geo[7]) > 1) fails.push('h: the picker layer does not cover exactly the clock cell ' + JSON.stringify(geo));
  fx.handle.setAttention(true);
  await sleep(700);
  if ((await surf()) !== 'ambient') fails.push('h: an attention arriving while the picker is open switched surface to ' + (await surf()));
  const bar = await chrome.eval("(function(){var a=document.querySelector('.rz-alert');return !!a&&a.getBoundingClientRect().height>10})()");
  if (!bar) fails.push('h: attention bar not shown while the picker is open');
  await chrome.tapSel('.amb-pk-ok').catch(() => {});
  await sleep(1200);
  if ((await surf()) !== 'ambient') fails.push('h: confirming the picker jumped to ' + (await surf()));
  fx.handle.setAttention(false);
  await sleep(500);
  // via Settings: choosing a face stays in Settings, leaving returns to Ambient
  await chrome.tapSel('.rz-set').catch(() => {});
  await sleep(500);
  await chrome.tapSel('[role="radio"]').catch(() => {});
  await sleep(1000);
  if ((await surf()) !== 'settings') fails.push('h: choosing a face in Settings left Settings for ' + (await surf()));
  await chrome.tapSel('.rz-set').catch(() => {});
  await sleep(600);
  if ((await surf()) !== 'ambient') fails.push('h: leaving Settings did not return to Ambient (got ' + (await surf()) + ')');
  return fails;
}

/**
 * Freeze stress: 40 rapid taps + 5 interrupted long-presses + 10 fast face switches on the clock cell, then the
 * page must still answer (a nav tap switches surface) and no overlay may be left behind.
 */
async function clockStress(chrome) {
  const fails = [];
  const c = await chrome.eval("(function(){var b=document.querySelector('.amb-clock').getBoundingClientRect();return [b.left+b.width/2,b.top+b.height/2]})()");
  for (let i = 0; i < 40; i++) { await chrome.touch('touchStart', c[0], c[1]); await sleep(25); await chrome.touch('touchEnd', 0, 0); await sleep(15); }
  for (let i = 0; i < 5; i++) { await chrome.touch('touchStart', c[0], c[1]); await sleep(350); await chrome.touch('touchEnd', 0, 0); await sleep(120); }
  // open the picker and switch faces as fast as taps can go
  await chrome.touch('touchStart', c[0], c[1]); await sleep(1000); await chrome.touch('touchEnd', 0, 0); await sleep(300);
  for (let i = 0; i < 10; i++) { await chrome.tapSel('.amb-pk-nav.is-next').catch(() => {}); await sleep(30); }
  await chrome.tapSel('.amb-pk-no').catch(() => {});
  await sleep(500);
  const overlay = await chrome.eval("(function(){var o=document.querySelectorAll('.rz-overlay');for(var i=0;i<o.length;i++){if(o[i].style.display!=='none')return true;}return false})()");
  if (overlay) fails.push('k: an overlay is still visible after the stress run');
  // the page still responds: tapping WATCH switches the surface, tapping the RZ cell comes back
  await chrome.tapSel('.rz-navcell:nth-child(2)').catch(() => {});
  await sleep(500);
  const onWatch = await chrome.eval("document.querySelector('.rz-surface').className.indexOf('rz-surface-watch')>=0");
  if (!onWatch) fails.push('k: the page did not respond to a nav tap after the stress run (frozen?)');
  await chrome.tapSel('.rz-brand').catch(() => {});
  await sleep(500);
  const home = await chrome.eval("document.querySelector('.rz-surface').className.indexOf('rz-surface-ambient')>=0");
  if (!home) fails.push('k: the RZ cell did not return to Ambient after the stress run');
  return fails;
}

/**
 * Global safety net: an uncaught error while the picker is open resets the clock cell (overlay gone, holds released,
 * input works again) and the screen stays where it was.
 */
async function safetyNet(chrome) {
  const fails = [];
  const c = await chrome.eval("(function(){var b=document.querySelector('.amb-clock').getBoundingClientRect();return [b.left+b.width/2,b.top+b.height/2]})()");
  await chrome.touch('touchStart', c[0], c[1]); await sleep(1000); await chrome.touch('touchEnd', 0, 0); await sleep(300);
  const open = await chrome.eval("document.querySelector('.amb-picker').style.display==='block'");
  if (!open) return ['n: the picker did not open for the safety-net test'];
  await chrome.eval("setTimeout(function(){throw new Error('rz-test: deliberate uncaught error')},0);0");
  await sleep(600);
  const st = await chrome.eval("(function(){var p=document.querySelector('.amb-picker');return {shown:p&&p.style.display!=='none',surf:(document.querySelector('.rz-surface').className.match(/rz-surface-(\\w+)/)||[])[1]}})()");
  if (st.shown) fails.push('n: an uncaught error left the picker layer open');
  if (st.surf !== 'ambient') fails.push('n: an uncaught error moved the screen to ' + st.surf);
  const c2 = await chrome.eval("(function(){var b=document.querySelector('.amb-clock').getBoundingClientRect();return [b.left+b.width/2,b.top+b.height/2]})()");
  await chrome.touch('touchStart', c2[0], c2[1]); await sleep(1000); await chrome.touch('touchEnd', 0, 0); await sleep(300);
  const again = await chrome.eval("document.querySelector('.amb-picker').style.display==='block'");
  if (!again) fails.push('n: the clock cell did not accept a long-press after the recovery');
  await chrome.tapSel('.amb-pk-no').catch(() => {});
  await sleep(300);
  return fails;
}

/** The cards must not move or resize by a pixel while a flip runs (leaves live inside the fixed card). */
async function flipStable(chrome) {
  const before = await chrome.eval(CARDS);
  let during = null;
  for (let i = 0; i < 60 && !during; i++) {
    if (await chrome.eval("!!document.querySelector('.cf-flip-leaf[class*=\"is-run\"]')")) during = await chrome.eval(CARDS);
    else await sleep(50);
  }
  await sleep(700);
  const after = await chrome.eval(CARDS);
  if (during === null) return ['j: no flip observed within 3 s'];
  return before === during && during === after ? [] : ['j: flip cards moved or resized during a flip'];
}

const rows = [];
let failures = 0;
const baseline = new Map();
function same(a, b) {
  if (a.length !== b.length) return false;
  return a.every((x, i) => x.every((v, j) => Math.abs(v - b[i][j]) <= 0.6));
}

const bandBase = new Map();
async function audit(chrome, label, key, scenario, photo, pkey = key) {
  // the burn-in guard nudges the frame by a pixel every 3 minutes; a long run would see that as a "moved" masthead
  await chrome.eval("(function(){var f=document.querySelector('.rz-frame');if(f){f.style.webkitTransform='none';f.style.transform='none';}})()");
  const res = await chrome.eval(PAGE);
  const fails = [...new Set(res.fail)];
  // p: band geometry identical before / during / after a photo upload
  if (photo === 'before') bandBase.set(pkey, res.boxes.band);
  else if (photo && bandBase.has(pkey) && !same(bandBase.get(pkey), res.boxes.band)) fails.push(`p: control band moved/resized while ${photo}`);
  if (photo) {
    const st = await chrome.eval(`(function(){var c=document.querySelector('.ag-photo');var l=c&&c.querySelector('.ag-cl');var hp=document.querySelector('.ag-hphoto');return {cls:c?c.className:'',label:l?l.textContent:'',hero:hp&&hp.style.display!=='none'?hp.textContent:''};})()`);
    if (photo === 'uploading' && !/is-busy/.test(st.cls)) fails.push('p: photo cell not busy while uploading (' + st.cls + ', notice: "' + (await chrome.eval("(function(){var n=document.querySelector('.rz-note');return n?n.textContent:'';})()")) + '")');
    if (photo === 'uploading' && !/보내는 중|준비 중|^\d+%$/.test(st.label)) fails.push('p: no progress in the photo cell: "' + st.label + '"');
    if (photo === 'sent' && /is-busy/.test(st.cls)) fails.push('p: photo cell still busy after the upload');
    if (photo === 'sent' && !/보낸 사진/.test(st.hero)) fails.push('p: hero has no "보낸 사진" line after the upload');
  }
  // d: same boxes as with normal data
  if (scenario === 'normal') baseline.set(key, res.boxes);
  else if (scenario === 'adversarial' && baseline.has(key)) {
    const base = baseline.get(key);
    if (!same(base.mast, res.boxes.mast)) fails.push('d: masthead moved/resized with adversarial data ' + JSON.stringify(base.mast.find((b, i) => !res.boxes.mast[i] || b.some((v, j) => Math.abs(v - res.boxes.mast[i][j]) > 0.6))) + ' -> ' + JSON.stringify(res.boxes.mast.find((b, i) => !base.mast[i] || b.some((v, j) => Math.abs(v - base.mast[i][j]) > 0.6))));
    if (!same(base.band, res.boxes.band)) fails.push('d: control band moved/resized with adversarial data');
  }
  failures += fails.length;
  rows.push({ label, scenario, controls: res.controls, min: Math.round(res.minCtl), fails });
}

setQuery('?facetest=1');
const fx = await startFixtureServer();
const chrome = await launchChrome();
const sample = sampleJpegFile();
try {
  const video = await attachFakeVideo(fx);
  // the host will tell the tablet the extension's state in `media.ext`; until it does, a page hook overlays it from
  // localStorage ('rz.testext', set only around the "what to do on the Mac" checks below)
  await chrome.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(function(){var P=JSON.parse,E=null;try{E=P(localStorage.getItem('rz.testext')||'null');}catch(e){}if(!E)return;JSON.parse=function(){var v=P.apply(this,arguments);try{var m=v&&v.t==='state'&&v.slices&&v.slices.media?v.slices.media:v&&v.t==='patch'&&v.slice==='media'&&v.value?v.value:null;if(m){m.ext=E;if(E.notab)m.tab=null;}}catch(e){}return v;};})();`,
  });
  await chrome.viewport(1024, 768);
  await openTablet(chrome, fx, 'light');
  fx.handle.setAttention(true);
  for (const theme of THEMES) {
    await setTheme(chrome, fx, theme);
    // every registered clock face: mount in several boxes, tick 0..61 s with a fake clock, resize, unmount
    {
      const n = (await chrome.eval('window.__rzFaces.ids().length')) || 0;
      for (let idx = 0; idx < n; idx++) {
        for (const [bw, bh] of [[1004, 495], [748, 640], [355, 420], [630, 150], [1330, 780]]) {
          const r = JSON.parse(await chrome.eval(`JSON.stringify(window.__rzFaces.exercise(${idx}, ${bw}, ${bh}, '${theme}'))`));
          const fails = [];
          for (const e of r.errors) fails.push('face: exception ' + e);
          if (r.boxChanged) fails.push('face: tick() changed the root box');
          for (const o of r.outside) fails.push('face: element outside the box ' + o);
          for (const l of r.literal) fails.push('face: inline literal colour on ' + l);
          failures += fails.length;
          rows.push({ label: `${theme} face ${r.id} ${bw}x${bh}`, scenario: 'faces', controls: 0, min: 0, fails });
        }
      }
    }
    for (const [w, h] of SIZES_ARG || SIZES) {
      await chrome.viewport(w, h);
      await sleep(800);
      for (const scenario of ['normal', 'adversarial', 'zero']) {
        fx.handle.apply(scenario);
        await sleep(500);
        const tag = `${theme} ${w}x${h}`;
        fx.server.director.pin('ambient');
        await sleep(500);
        await audit(chrome, `${tag} ambient`, `${tag} ambient`, scenario);
        if (scenario === 'normal' && !quick) {
          // DK's clock is the default face since 2026-11-23, so the flip checks choose the flip face explicitly (and put it back)
          const remount = async () => { fx.server.director.pin('watch'); await sleep(400); fx.server.director.pin('ambient'); await sleep(700); };
          await chrome.eval("localStorage.setItem('rz.face.v2','flip')");
          await remount();
          await audit(chrome, `${tag} ambient (flip face)`, `${tag} ambient-flip`, 'flip');
          const f = await flipStable(chrome);
          if (f.length) { failures += f.length; rows.push({ label: `${tag} ambient flip`, scenario, controls: 0, min: 0, fails: f }); }
          await chrome.eval("localStorage.removeItem('rz.face.v2')");
          await remount();
        }
        if (scenario === 'normal') {
          const sf = await clockStress(chrome);
          if (sf.length) { failures += sf.length; rows.push({ label: `${tag} clock stress`, scenario, controls: 0, min: 0, fails: sf }); }
          const sn = await safetyNet(chrome);
          if (sn.length) { failures += sn.length; rows.push({ label: `${tag} safety net`, scenario, controls: 0, min: 0, fails: sn }); }
          const hr = await holdRegression(chrome, fx);
          if (hr.length) { failures += hr.length; rows.push({ label: `${tag} hold regression`, scenario, controls: 0, min: 0, fails: hr }); }
          fx.server.director.pin('ambient');
          await sleep(600);
        }
        // Settings (core surface) and the clock-face picker layer (long-press the clock cell)
        await chrome.tapSel('.rz-set').catch(() => {});
        await sleep(600);
        await audit(chrome, `${tag} settings`, `${tag} settings`, scenario);
        {
          // k: the away line follows the Mac's tabletApprove (fixtures: normal 'off', adversarial 'away-only', zero 'on')
          const want = { normal: /꺼져 있어 쓰이지 않습니다/, adversarial: /켜 둔 동안만/, zero: /서브에이전트·Codex/ }[scenario];
          const got = await chrome.eval("(function(){var c=document.querySelectorAll('.st-row');for(var i=0;i<c.length;i++){var l=c[i].querySelector('.st-labt');if(l&&l.textContent==='자리 비움'){var d=c[i].querySelector('.st-d');return d?d.textContent:'';}}return '';})()");
          if (!want.test(got)) { failures++; rows[rows.length - 1].fails.push(`k: away line "${got}" does not match tabletApprove (${scenario})`); }
        }
        await chrome.tapSel('.rz-set').catch(() => {});
        await sleep(400);
        fx.server.director.pin('ambient');
        await sleep(600);
        if (scenario === 'normal') {
          const c = await chrome.eval("(function(){var b=document.querySelector('.amb-clock').getBoundingClientRect();return [b.left+b.width/2,b.top+b.height/2]})()");
          await chrome.touch('touchStart', c[0], c[1]);
          await sleep(1000);
          await chrome.touch('touchEnd', 0, 0);
          await sleep(500);
          await audit(chrome, `${tag} face picker`, `${tag} picker`, scenario);
          await chrome.tapSel('.amb-pk-no').catch(() => {});
          await sleep(300);
        }
        video.load(scenario === 'adversarial');
        fx.server.director.pin('watch');
        await sleep(900);
        await audit(chrome, `${tag} watch`, `${tag} watch`, scenario);
        fx.server.director.pin('agents');
        await sleep(900);
        await audit(chrome, `${tag} agents request/auto`, `${tag} agents-auto`, scenario);
        if (scenario !== 'zero') {
          // On a short screen the list shows only a row or two (the permission request fills the rest) and is scrolled to
          // the row with the request; scroll it back like a finger would, so the first "working" row can be tapped.
          await chrome.eval("(function(){var l=document.querySelector('.ag-list');if(l)l.scrollTop=0;})()");
          await sleep(150);
          const tapErr = await chrome.tapSel('.ag-row.is-working').then(() => null, (e) => e.message);
          await sleep(300);
          const picked = await chrome.eval("!!document.querySelector('.ag-row.is-sel.is-working')");
          if (!picked) { failures++; rows.push({ label: `${tag} agents session`, scenario, controls: 0, min: 0, fails: ['p: could not select a working session: ' + (tapErr || 'the tap did not select it')] }); }
          if (scenario === 'normal') {
            // q with other prompt counts (modules.agents.prompts takes 1..8)
            for (const n of [1, 3, 5, 8]) {
              fx.handle.setPrompts(['계속 진행해줘', '테스트를 돌려줘', '변경 사항을 커밋해줘', '문구 4', '문구 5', '문구 6', '문구 7', '문구 8'].slice(0, n));
              await sleep(400);
              await audit(chrome, `${tag} agents prompts ${n}`, `${tag} agents-prompts-${n}`, `prompts ${n}`);
            }
            fx.handle.setPrompts(['계속 진행해줘', '테스트를 돌려줘', '변경 사항을 커밋해줘']);
            await sleep(400);
          }
          const pk = `${tag} agents-photo ${scenario}`;
          await audit(chrome, `${tag} agents session`, `${tag} agents-session`, scenario, 'before', pk);
          // pick a photo for the selected session (if its cell is live), measure while held, then after
          const live = await chrome.eval(`(function(){var i=document.querySelector('.ag-file');if(!i||i.disabled||i.style.display==='none')return false;var b=i.getBoundingClientRect();return b.width>0&&b.height>0;})()`);
          if (live) {
            await chrome.setFile('.ag-file', sample);
            for (let i = 0; i < 40 && !fx.handle.releasePhoto; i++) await sleep(100);
            await sleep(200);
            await audit(chrome, `${tag} agents uploading`, pk, scenario + '+up', 'uploading');
            if (fx.handle.releasePhoto) fx.handle.releasePhoto();
            else {
              rows[rows.length - 1].fails.push('p: the upload never reached the host');
              failures++;
            }
            await sleep(700);
            await audit(chrome, `${tag} agents photo sent`, pk, scenario + '+sent', 'sent');
          } else {
            // DESIGN: the narrowest bucket drops secondary cells; on a short screen (rz-short, a phone held sideways)
            // the photo cell is hidden by design (agents.css), so there is nothing to upload with. Check that, not an upload.
            const short = await chrome.eval("(function(){var r=document.getElementById('app');return !!r&&/(^| )rz-short( |$)/.test(r.className);})()");
            const hidden = await chrome.eval("(function(){var c=document.querySelector('.ag-photo');return !!c&&getComputedStyle(c).display==='none';})()");
            const fails = short && hidden ? [] : ['p: photo cell not live for the selected session' + (short ? ' (rz-short but not hidden)' : '')];
            failures += fails.length;
            rows.push({ label: `${tag} agents uploading (photo cell hidden by design in rz-short)`, scenario, controls: 0, min: 0, fails });
          }
        }
      }
      // Watch: the "what to do on the Mac" screens (not connected / old version / waiting for [허용] / a YouTube tab
      // the extension could not get into, which only a reload of that tab fixes), normal data
      for (const st of ['none', 'gone', 'stale', 'pending', 'reload']) {
        fx.handle.apply('normal');
        const ext =
          st === 'reload' ? { state: 'connected', wantVersion: '0.2.0', port: fx.port, unreached: 12, notab: true } :
          st === 'gone' ? { state: 'none', wantVersion: '0.2.0', port: fx.port, last: { version: '0.2.0', openedAt: 1, closedAt: 2, code: 1001, why: 'x' } } :
          { state: st, staleVersion: '0.1.0', wantVersion: '0.2.0', pendingCode: '4821', port: fx.port };
        await chrome.eval(`localStorage.setItem('rz.testext', ${JSON.stringify(JSON.stringify(ext))})`);
        await setTheme(chrome, fx, theme);
        fx.server.director.pin('ambient');
        await sleep(300);
        fx.server.director.pin('watch');
        await sleep(900);
        const guideShown = await chrome.eval("!!document.querySelector('.gd')&&document.querySelector('.gd').getBoundingClientRect().width>0");
        await audit(chrome, `${w}x${h} ${theme} watch ${st}`, `${w}x${h} ${theme} watch-${st}`, 'normal');
        if (!guideShown) { failures++; rows[rows.length - 1].fails.push('guide: the "what to do on the Mac" panel is not shown'); }
      }
      await chrome.eval("localStorage.removeItem('rz.testext')");
      await setTheme(chrome, fx, theme);
    }
  }
} finally {
  chrome.close();
  await fx.close();
}
const pad = (s, n) => String(s).padEnd(n);
for (const r of rows) {
  console.log(`${r.fails.length ? 'FAIL' : ' ok '} ${pad(r.label, 36)} ${pad(r.scenario, 12)} 컨트롤 ${String(r.controls).padStart(2)}개 최소 ${r.min}px`);
  for (const f of r.fails.slice(0, 12)) console.log('       - ' + f);
  if (r.fails.length > 12) console.log(`       … ${r.fails.length - 12}건 더`);
}
console.log(failures ? `\n실패 ${failures}건 (${rows.filter((r) => r.fails.length).length}/${rows.length} 화면)` : `\n${rows.length}개 화면·데이터 조합 모두 통과`);
process.exit(failures ? 1 : 0);
