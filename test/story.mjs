// Bedtime stories (ACCEPTANCE D) against a local mock of the Anthropic streaming API — real SDK, no network, no cost.
import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { chromium } from './browser.mjs';
import { fixedDay } from './fixed-day.mjs';
import yauzl from 'yauzl';
import { todayLost } from './today-lost.mjs';

const { CODE } = process.env;
let failures = 0;
const ok = (c, m) => { if (!c) { failures++; console.log('  FAIL', m); } else console.log('  ok  ', m); };
console.log('stories');
const freePort = () => new Promise((res) => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => res(p)); }); });

// ---- mock Messages API (SSE)
const calls = [], importCalls = [];
let upstreamClosedEarly = false;
const openaiCalls = [], artCalls = [];
const mock = http.createServer((req, res) => {
  if (req.url === '/v1/images/edits') {   // OpenAI's image model: the first call is turned down by its safety system, the rest draw a small PNG
    const chunks = []; req.on('data', (d) => chunks.push(d));
    req.on('end', async () => {
      const raw = Buffer.concat(chunks); openaiCalls.push({ headers: req.headers, raw });
      if (openaiCalls.length === 1) { res.writeHead(400, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: { message: 'Your request was rejected by the safety system.' } })); }
      const png = await createRequire(import.meta.url)('sharp')({ create: { width: 400, height: 600, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
        .composite([{ input: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="400"><circle cx="100" cy="90" r="80" fill="#F8DCC6"/><rect x="40" y="170" width="120" height="220" fill="#8E5BE0"/></svg>'), left: 100, top: 100 }]).png().toBuffer();
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: [{ b64_json: png.toString('base64') }], usage: { input_tokens: 500, output_tokens: 6000 } }));
    });
    return;
  }
  let body = ''; req.on('data', (d) => { body += d; });
  req.on('end', async () => {
    const b = JSON.parse(body); calls.push({ url: req.url, headers: req.headers, body: b });
    const mc = b.messages[0].content, facts = typeof mc === 'string' ? mc : mc.map((x) => x.text || '').join('\n');   // ask-the-guide sends blocks; photos send image blocks too
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const ev = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    ev('message_start', { message: { id: 'msg_1', type: 'message', role: 'assistant', model: b.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } });
    ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    const refuse = facts.includes('REFUSE'), slow = facts.includes('SLOW');
    const trans = String(b.system).startsWith('Translate');
    const photo = String(b.system).includes('"cap"');   // look at today's photos: JSON per id; a stop from the STOPS line, plus junk that must be dropped
    const pids = [...facts.matchAll(/^id: (\S+)$/gm)].map((m) => m[1]), stop0 = (/STOPS: "([^"]*)"/.exec(facts) || [])[1] || '';
    const snapn = String(b.system).includes('photo book of a trip');   // a book from photos: its name and its days' names as JSON
    const quiz = String(b.system).includes('"ok":');   // the memory game answers JSON (once with a bad item, which must be dropped)   // translate: answer JSON [{id, tr}] for the items it was given
    const sysText = JSON.stringify(b.system);   // the import sends system as blocks (the redacted manual cached in the second one)
    const vf = String(b.system).startsWith('You check places for a family trip');   // the web check (phase 3)
    const dayCh = String(b.system).startsWith('You change one day of a family trip');   // change this day (phase 2)
    const planRoute = String(b.system).startsWith('You plan family trips for Thai');   // plan with the helper: the route, as JSON
    const imp = sysText.includes('Trip Operations Manual') || sysText.includes('You plan a family trip and write') ? (facts.includes('top level and its days') ? 'top' : facts.includes('pocket guide') ? 'info' : facts.startsWith('Suggest places to eat') ? 'restsug' : facts.startsWith('List EVERY restaurant') ? 'restlist' : facts.startsWith('List only the area headings') ? 'restareas' : facts.startsWith('For these areas') ? 'restnames' : facts.startsWith('For each of these places') ? 'rest' : 'other')
      : sysText.includes("children's pages") ? 'kids' : sysText.includes('playful pages') ? 'extras' : sysText.includes('passport pages') ? 'passport' : sysText.includes('You translate a family trip guide') ? 'thai' : null;
    if (imp) importCalls.push({ step: imp, system: sysText, user: facts });
    // the book's pictures (server/bookart.js): SVG per day / crest / guide, the guides' names as JSON; the first day answer is unsafe (a script), so it is asked again
    const art = String(b.system).startsWith('You draw the pictures') ? (facts.startsWith('Invent the two guide') ? 'names' : facts.startsWith('Draw day') ? 'day' : facts.startsWith("Draw the book's crest") ? 'crest' : 'guide') : null;
    if (art) artCalls.push({ kind: art, user: facts, system: String(b.system) });
    const ARTA = {
      day: () => (artCalls.length === 1 ? '<svg viewBox="-4 -4 108 108" xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><circle cx="50" cy="50" r="46" fill="#DDF2FF"/></svg>'
        : `Here it is:\n<svg viewBox="-4 -4 108 108" xmlns="http://www.w3.org/2000/svg"><defs><clipPath id="t${artCalls.length}"><circle cx="50" cy="50" r="46"/></clipPath></defs><circle cx="50" cy="50" r="50" fill="#fff"/><circle cx="50" cy="50" r="46" fill="#DDF2FF"/><g clip-path="url(#t${artCalls.length})"><rect x="0" y="60" width="100" height="40" fill="#8FD36B" stroke="#22213A" stroke-width="2.4"/><circle cx="76" cy="26" r="9" fill="#FFD54A" stroke="#22213A" stroke-width="2.4"/></g></svg>`),
      crest: () => '<svg viewBox="0 0 200 200" xmlns="http://www.w3.org/2000/svg"><circle cx="100" cy="100" r="97" fill="#FBF3DC" stroke="#1F3A5F" stroke-width="4"/><text x="100" y="40" text-anchor="middle" font-family="sans-serif" font-weight="700">THE TEST HOP</text><circle cx="100" cy="110" r="30" fill="#E05A7A" stroke="#1F3A5F" stroke-width="4"/></svg>',
      names: () => ([2, 3].includes(artCalls.filter((c) => c.kind === 'names').length) ? 'sorry, no names today' : JSON.stringify({ guides: [{ key: 'momo', kind: 'crab', colour: '#FF8A5B', name: { th: 'โมโม่', en: 'Momo' }, hello: { th: 'สวัสดี {name}! โมโม่กับเปปเปอร์จะพาเที่ยว', en: 'Hi {name}! Momo and Pepper will show you around' } }, { key: 'pepper', kind: 'seagull', colour: '#D9E6F2', name: { th: 'เปปเปอร์', en: 'Pepper' }, hello: { th: 'เปปเปอร์บินอยู่บนฟ้านะ', en: 'Pepper is up in the sky' } }] })),   // the second run's two tries at the names come back unusable, so that run fails
      guide: () => '<svg viewBox="0 0 120 120" xmlns="http://www.w3.org/2000/svg"><circle cx="60" cy="66" r="40" fill="#FF8A5B" stroke="#1e293b" stroke-width="4"/><circle cx="48" cy="60" r="5" fill="#1e293b"/><circle cx="72" cy="60" r="5" fill="#1e293b"/></svg>',
    };
    const en = (x) => ({ en: x }), L2 = (th, e) => ({ th, en: e });
    const IMP = {
      top: () => JSON.stringify({ slug: 'wrong-slug', title: en('The Test Hop · Testland'), from: '2027-03-10', to: '2027-03-11', tz: 'Asia/Tokyo', place: { en: 'Testland', flag: '🏳️' },
        days: [0, 1].map((i) => ({ title: en(`Day ${i + 1} of the test`), sleep: en('Test Inn'), planned: [{ en: 'Test Square', th: i ? null : '', zh: '測試', q: 'Test Square, Testland' }], moving: { en: 'Walk 5 min', th: ' ' },
          plan: [{ t: '09:00', en: 'Breakfast' }, { t: '10:30', go: true, h: { en: '🚕 Taxi to the fun zone' }, en: 'Taxi to the fun zone' }, { t: '11:00', go: true, h: { en: '🎈 Super Fun Zone opens' }, en: 'Super Fun Zone opens' }], tips: [en('Show the driver: 測試')], stay: { name: 'Test Inn', addr: '1 Test St', q: 'Test Inn, Testland' } })) }),
      info: () => JSON.stringify({ emergency: [{ label: en('All emergencies'), tel: '999', main: true }], lost: en('Stand still'), ifthen: { plans: { head: en('If… then…'), cols: [en('If'), en('Then')], rows: [[en('Rain'), en('The museum instead')]] } }, visa: { lede: en('Visa-free for Thais'), groups: [{ title: en('Bring'), items: [en('Passport')] }] }, guide: [{ title: en('Clocks'), text: en('One hour ahead') }, { title: en('Front desk'), text: en('Show booking ref KL4PQZ at check-in') }] }),
      restlist: () => JSON.stringify({ areas: [{ area: en('Test town'), kind: 0, names: ['Test Noodles', 'Test Dumplings'] }, { area: en('Test sweets'), kind: 2, names: ['Test Tarts'] }] }),
      // the list overflows once (stop_reason max_tokens below), so the fallback asks for the headings, then the names
      restareas: () => JSON.stringify({ areas: [{ area: en('Test town'), kind: 0 }, { area: en('Test sweets'), kind: 2 }] }),
      restnames: () => JSON.stringify({ areas: [{ area: en('Test town'), names: ['Test Noodles', 'Test Dumplings'] }, { area: en('Test sweets'), names: ['Test Tarts'] }] }),
      // the rows for the names asked; "Test Dumplings" is left out the first time so the retry is exercised
      rest: () => JSON.stringify({ items: JSON.parse(/Places: (\[.*\])/.exec(facts)[1]).filter((n) => n !== 'Test Dumplings' || importCalls.filter((c) => c.step === 'rest').length > 1).map((n) => ({ name: n, what: en(n === 'Test Tarts' ? 'Egg tarts' : 'Noodles'), pr: 'MOP 50', q: `${n}, Testland`, pick: n === 'Test Noodles' ? ['Day 1 · Lunch'] : [] })) }),
      // the passport's own pages: 14 doors (one broken), a customs form (a duplicate count dropped), and the little one's edition when asked
      passport: () => { const nd = (JSON.parse(/Trip: (\{.*\})\s*$/s.exec(facts)[1]).days || []).length;
        return JSON.stringify({ doors: [...Array.from({ length: 13 }, (_, i) => ({ e: '🎁', th: `ประตู ${i + 1}`, en: `Door ${i + 1} of the test` })), { th: 'x' }, { e: '🌙', th: 'พรุ่งนี้แล้ว!', en: 'Tomorrow!' }],
          declaration: { intro: L2('ฉันขอแจ้ง', 'I declare'), counts: [{ k: 'tarts', e: '🥧', pre: L2('ฉันกิน', 'I ate'), post: L2('ทาร์ต', 'tarts') }, { k: 'boats', e: '⛴️', pre: L2('ฉันนั่งเรือ', 'I rode'), post: L2('ครั้ง', 'boats') }, { k: 'tarts', pre: L2('ซ้ำ', 'dup'), post: L2('ซ้ำ', 'dup') }, { k: 'birds', e: '🐦', pre: L2('ฉันเห็น', 'I saw'), post: L2('นก', 'birds') }], texts: [{ k: 'funny', label: L2('เรื่องตลกคือ…', 'The funniest thing was…') }] },
          ...(/little one's edition/.test(facts) ? { little: { days: Array.from({ length: nd }, (_, i) => [{ k: 'boat', e: '⛴️', th: 'ชี้เรือ', en: `Point at a boat ${i + 1}` }, { k: 'toot', e: '🔊', th: 'ทำเสียงเรือ ปู๊น!', en: 'Make the boat horn: toot!' }, { k: 'sand', e: '🏖️', th: 'จับทราย', en: 'Touch the sand' }]), cert: L2('ชี้ แตะ ทำเสียงครบทริป', 'pointed, touched and tooted all trip') } } : {}) }); },
      extras: () => JSON.stringify({ wild: [{ name: L2('นกนางนวล', 'Seagull'), emo: '🐦', text: L2('บินเหนือท่าเรือ', 'Flies over the pier') }, { name: L2('ปูทะเล', 'Crab'), emo: '🦀', text: L2('ซ่อนอยู่ใต้ก้อนหิน', 'Hides under rocks') }], wildLabel: { emo: '🐾', title: L2('สัตว์ที่อาจได้เจอ', 'Animals we may meet'), short: L2('สัตว์', 'Animals') },
        firsts: [{ key: 'ferry', emoji: '⛴️', label: L2('นั่งเรือ', 'A ferry') }, { key: 'tram', emoji: '🚋', label: L2('นั่งรถราง', 'A tram') }, { key: 'tart', emoji: '🥧', label: L2('ทาร์ตไข่', 'An egg tart') }, { key: 'bad', label: 'x' }, { key: 'ferry', emoji: '⛴️', label: L2('ซ้ำ', 'dup') }],
        words: [{ k: 'hello', e: '👋', th: 'เฮลโล', en: 'Hello', note: L2('สวัสดี', 'Hi'), say: 'Hello, Kiki!', speak: { text: 'hello', lang: 'en-GB' } }, { k: 'thanks', e: '🙏', th: 'แธงกิ้ว', en: 'Thank you', note: L2('ขอบคุณ', 'Thanks'), speak: { text: 'thank you', lang: 'en-GB' } }, { k: 'bye', e: '👋', th: 'บ๊ายบาย', en: 'Bye', note: L2('ลาก่อน', 'Bye') }],
        food: [{ k: 'tart', e: '🥧', th: 'ทาร์ตไข่', en: 'Egg tart', note: L2('ไส้คัสตาร์ด', 'custard') }, { k: 'noodle', e: '🍜', th: 'บะหมี่', en: 'Noodles' }, { k: 'bun', e: '🥟', th: 'ซาลาเปา', en: 'Bun' }],
        map: { sea: L2('ทะเลทดสอบ', 'Test Sea'), stops: [{ k: 'inn', e: '🛏️', th: 'โรงแรม', en: 'Test Inn', q: 'Test Inn', x: 20, y: 40 }, { k: 'square', e: '🏮', th: 'จัตุรัส', en: 'Test Square', q: 'Test Square', x: 150, y: -3 }], days: [['inn'], ['square', 'inn', 'nowhere']] },
        stays: [{ name: 'Test Inn', why: L2('ใกล้ทุกอย่าง', 'Close to everything') }] }),
      kids: () => JSON.stringify({ days: [0, 1].map((i) => ({ learn: [{ name: L2('จัตุรัส', 'The square'), facts: [L2('กว้าง', 'Wide'), L2('เก่า', 'Old')], kid: L2('นับเสา', 'Count the posts') }], quiz: [{ q: L2('สีอะไร', 'What colour?'), a: L2('แดง', 'Red') }],
        mission: { title: L2('ไปกัน!', "Let's go!"), stamp: `TEST ${i + 1}`, facts: [L2('สนุก', 'Fun')], spot: [{ k: 'ball', e: '🟡', th: 'ลูกบอล', en: 'A ball' }] },
        tale: { th: 'วันนี้สนุก', en: 'Today was fun', scenes: [{ e: '🌉', h: L2('สะพาน', 'The bridge'), th: 'วันนี้สนุก', en: 'Today was fun' }] } })) }),
      thai: () => JSON.stringify(JSON.parse(facts).map((x) => `ไทย: ${x}`)),
      restsug: () => JSON.stringify({ areas: [{ area: en('Near the inn'), kind: 0, items: [{ name: 'Test Ramen', what: en('Ramen'), pr: '≈ ¥1,000', q: 'Test Ramen, Testland' }] }] }),
    };
    const ROUTE = () => JSON.stringify({ title: L2('ซากุระทดสอบ', 'Sakura test hop'), place: L2('โตเกียว', 'Tokyo'), countries: ['JP', 'xx1'], tz: 'Asia/Tokyo', from: '2030-01-01', why: L2('ฐานเดียว', 'One base'), season: L2('มักเย็นสบาย', 'Usually mild'), cost: L2('≈ ¥12,000 ต่อวัน', '≈ ¥12,000 a day'), money: { cur: 'jpy', stay: [18000, '30,000'], move: [20000], flights: [60000, 90000], junk: 1 }, ahead: [L2('ตั๋วรถไฟ', 'Train seats'), '', null],
      days: [0, 1, 2].map((i) => ({ date: '2030-01-0' + (i + 1), town: i < 2 ? L2('โตเกียว', 'Tokyo') : L2('ฮาโกเนะ', 'Hakone'), title: L2(`วันที่ ${i + 1}`, `Day ${i + 1} in Tokyo`), emoji: '🗼', stops: [L2('สวนอุเอโนะ', 'Ueno Park'), { ...L2('ชื่อที่ผู้ช่วยเขียน', 'As the helper wrote it'), id: 's1' }, ...(i ? [] : [{ ...L2('มุมลับ', 'A secret corner'), new: true }])], sleep: L2('อุเอโนะ', 'Ueno'), kid: L2('เป็ดในสระ', 'Ducks on the pond'), move: i ? '' : L2('รถไฟ ≈ 45 นาที', 'Train ≈ 45 min'), junk: 'x' })) });
    const eatFill = String(b.system).startsWith('You find places to eat');   // the eat library: a town's places, as JSON (with junk to clean)
    const EATS = () => JSON.stringify({ places: [{ name: 'Ichiran Test', zh: '一蘭', kind: 0, area: L2('อุเอโนะ', 'Ueno'), tag: L2('ราเมน', 'Ramen'), what: L2('ราเมน', 'Ramen in booths'), why: L2('เสิร์ฟเร็ว', 'Fast'), pr: L2('≈ ¥1,000', '≈ ¥1,000'), hours: L2('เปิดถึงดึก', 'Open late'), q: 'Ichiran Test, Ueno, Tokyo', st: 'open', url: 'https://example.com/i' },
      { name: 'ichiran test' }, { name: '' }, { name: 'Zoo Court', kind: 7, st: 'probably', url: 'javascript:alert(1)', pick: ['Day 1 · Lunch'] }] });
    const planIdeas = String(b.system).startsWith('You suggest where');   // "where shall we go?"
    const IDEAS = () => JSON.stringify({ ideas: [{ place: L2('ดานัง', 'Da Nang'), cc: 'VN', emoji: '🏖️', why: L2('ทะเลตื้น', 'A shallow sea'), fly: L2('≈ 1 ชม. 45', '≈ 1 h 45'), days: 4 }, { place: '', cc: 'jp' }, { place: L2('ซิดนีย์', 'Sydney'), cc: 'australia', days: 99 }] });
    const badJson = imp === 'kids' && importCalls.filter((c) => c.step === 'kids').length === 1;   // the first kids' answer is broken JSON (a missing comma), as a live run once got
    const DAYCH = () => JSON.stringify({ why: L2('ฝนตก เลยไปพิพิธภัณฑ์ในร่ม', 'Rain, so an indoor museum'), title: L2('วันฝนตกในพิพิธภัณฑ์', 'A rainy day at the museum'), emoji: '☔',
      plan: [{ t: '09:00', h: L2('🥐 มื้อเช้าสบายๆ', '🥐 Slow breakfast'), th: 'มื้อเช้าที่โรงแรม', en: 'Breakfast at the inn' }, { t: '10:00', go: true, h: L2('🚕 แท็กซี่ไปพิพิธภัณฑ์', '🚕 Taxi to the museum'), th: 'แท็กซี่ 10 นาที', en: 'Taxi 10 min' }, { t: '12:00', go: true, h: L2('🍜 มื้อกลางวัน', '🍜 Lunch'), th: 'บะหมี่', en: 'Noodles' }],
      planned: [{ th: 'พิพิธภัณฑ์ทดสอบ', en: 'Test Museum', q: 'Test Museum, Testland', kind: 'place' }], legs: [{ from: 'Test Inn', to: 'Test Museum', by: L2('แท็กซี่', 'Taxi'), min: 10 }],
      planB: L2('ถ้าฝนหยุด เดินเล่นที่จัตุรัส', 'If it stops raining, the square'), tips: [L2('พกร่ม', 'Bring an umbrella')] });
    const VF = () => JSON.stringify({ places: [{ i: 1, st: 'closed', hours: '10:00–18:00', note: L2('ปิดถาวรตั้งแต่ปี 2026', 'Closed for good since 2026'), url: 'https://example.com/test-square' }] });
    const two = planRoute && facts.includes('Give TWO different routes');
    const parts = eatFill ? [EATS()] : planIdeas ? [IDEAS()] : two ? [JSON.stringify({ routes: [{ ...JSON.parse(ROUTE()), label: L2('เมืองเดียว', 'One base'), why: L2('ไม่ต้องย้ายกระเป๋า', 'No packing up') }, { ...JSON.parse(ROUTE()), label: L2('สองเมือง', 'Two towns'), why: L2('ได้เห็นมากขึ้น', 'See more'), days: [] }, 'junk'] })] : vf ? [VF()] : dayCh ? [DAYCH()] : planRoute ? [ROUTE()] : art ? [ARTA[art]()] : imp ? [badJson ? '{"days":[{"learn":[{"name":{"th":"x" "en":"x"}}]}]}' : IMP[imp]()] : photo ? [JSON.stringify(pids.map((id, k) => (k === 0 ? { id, cap: '## เด็กๆ **ยิ้ม** หน้าปราสาท', tags: ['kids', 'Character', 'bogus', 'kids'], place: stop0, best: true } : { id, cap: 'เรากินติ่มซำ', tags: ['food'], place: 'Narnia', best: 'yes' })))]
      : snapn ? ['```json\n' + JSON.stringify({ title: { th: 'เขาใหญ่ทุ่งดอกไม้', en: 'Khao Yai in bloom' }, days: [{ day: 1, th: 'ทานตะวันยามเช้า', en: 'Sunflowers at breakfast', emoji: '🌻' }, { day: 2, th: 'ฝนพรำ', en: 'Drizzle', emoji: '🌧️' }, { day: 9, th: 'x', en: 'x' }] }) + '\n```']
      : quiz ? ['```json\n[{"q":"เมื่อวานมีมี่บอกว่าปลาอยู่ที่ไหน","a":[{"e":"💧","t":"ในน้ำ"},{"e":"🌳","t":"บนต้นไม้"},{"e":"🚌","t":"บนรถบัส"}],"ok":0},',
      '{"q":"ไปไหนมา","a":[{"e":"🏰","t":"ดิสนีย์"},{"e":"🏖️","t":"ทะเล"},{"e":"🏔️","t":"ภูเขา"}],"ok":0},{"q":"bad","a":[{"t":"x"}],"ok":3}]\n```']
      : trans ? [JSON.stringify(JSON.parse(facts).map((x) => ({ id: x.id, tr: `${x.to}:${x.text}` })))]
      : refuse ? ['ขอโทษ'] : ['# นิทาน\n', '**กาลครั้งหนึ่ง** มีมี่บอกว่า ', '“ปลาอยู่ในน้ำเหมือนหนูเลย” ', 'ฝันดีนะ'];
    // (IncomingMessage 'close' fires once the body is read, so only the response side tells us the client went away)
    let closed = false; res.on('close', () => { if (!res.writableEnded) { closed = true; upstreamClosedEarly = true; } });
    for (const p of parts) {
      if (closed) return;
      ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: p } });
      await new Promise((r) => setTimeout(r, slow ? 700 : 20));
    }
    ev('content_block_stop', { index: 0 });
    const tooLong = imp === 'restlist' && importCalls.filter((c) => c.step === 'restlist').length === 1;   // the guide's first list answer runs out of room
    ev('message_delta', { delta: { stop_reason: refuse ? 'refusal' : tooLong ? 'max_tokens' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 20 } });
    ev('message_stop', {});
    res.end();
  });
});
const mockPort = await freePort(); await new Promise((r) => mock.listen(mockPort, r));

// ---- app server with ANTHROPIC_* pointing at the mock, own database
const { Client } = createRequire(import.meta.url)('pg');
const admin = new Client({ connectionString: process.env.TEST_DATABASE_URL }); await admin.connect();
const dbName = 'mb_story_' + Date.now().toString(36); await admin.query(`CREATE DATABASE ${dbName}`);
const u = new URL(process.env.TEST_DATABASE_URL); u.pathname = '/' + dbName;
const port = await freePort(), data = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-story-'));
const srv = spawn(process.execPath, ['server/index.js'], { cwd: process.cwd(), stdio: ['ignore', 'ignore', 'inherit'],
  env: { ...process.env, PORT: String(port), DATA_DIR: data, DATABASE_URL: u.toString(), ANTHROPIC_API_KEY: 'test-key', ANTHROPIC_BASE_URL: `http://localhost:${mockPort}`, OPENAI_API_KEY: 'test-openai', OPENAI_BASE_URL: `http://localhost:${mockPort}`, STORY_DAILY: '18', PLANNER_MONTHLY: '1', EATS_STARTER: '0', PHOTO_AI: '1', ART_RUNS: '2', BACKUP_TOKEN: 'story-backup-token-0123456789' } });
const BASE = `http://localhost:${port}`;
try {
  for (let i = 0; i < 80; i++) { try { if ((await fetch(BASE + '/healthz')).ok) break; } catch (_) {} await new Promise((r) => setTimeout(r, 250)); }
  const ck = (await fetch(BASE + '/api/login', { method: 'POST', headers: { 'x-mb': '1', 'content-type': 'application/json' }, body: JSON.stringify({ code: CODE, name: 'แม่' }) })).headers.get('set-cookie').split(';')[0];
  const H = { 'x-mb': '1', cookie: ck, 'content-type': 'application/json' };
  const T = 'hk-macau-2026';
  const put = (u2, b) => fetch(BASE + u2, { method: 'PUT', headers: H, body: JSON.stringify(b) });
  const story = (b, signal) => fetch(BASE + '/api/b/story', { method: 'POST', headers: H, body: JSON.stringify(b), signal });
  const state = async () => (await fetch(BASE + '/api/b/state', { headers: { cookie: ck } })).json();
  const events = (txt) => txt.split('\n\n').filter(Boolean).map((c) => ({ ev: (/^event: (.*)$/m.exec(c) || [])[1] || null, data: JSON.parse((/^data: (.*)$/m.exec(c) || [])[1] || '{}') }));

  ok((await state()).features.story === true, 'story feature on when ANTHROPIC_API_KEY is set');
  ok((await story({ trip: T, day: 0, lang: 'th' })).status === 422 && calls.length === 0, 'day with nothing written → 422, model not called');

  await put('/api/b/entries/q-story-0001', { trip: T, day: 1, kind: 'quote', child: 'mika', text: 'ปลาอยู่ในน้ำเหมือนหนูเลย' });
  await put('/api/b/places', { trip: T, key: 'Hong Kong Disneyland', day: 1, name: { en: 'Hong Kong Disneyland', th: 'ฮ่องกงดิสนีย์แลนด์' } });
  await put(`/api/b/entries/${T}.fav.d1`, { trip: T, day: 1, kind: 'fav', text: 'ไอติมมิกกี้' });
  const r = await story({ trip: T, day: 1, lang: 'th' });
  ok(r.headers.get('content-type').startsWith('text/event-stream'), 'streams as server-sent events');
  const evs = events(await r.text());
  ok(evs.filter((e) => !e.ev).length === 4 && evs.at(-1).ev === 'done', `text arrives in chunks, then done (${evs.length} events)`);
  const saved = (await state()).entries.find((e) => e.id === `${T}.story.d1`);
  ok(saved && !saved.text.includes('#') && !saved.text.includes('**') && saved.text.includes('ฝันดี'), 'markdown removed before saving; story kept with the day');
  const c = calls[0];
  ok(c.body.model === 'claude-sonnet-5-5' && c.body.fallbacks === 'default' && String(c.headers['anthropic-beta']).includes('server-side-fallback-2026-07-01'), 'model + server-side refusal fallback opted in');
  ok(typeof c.body.messages[0].content === 'string' && !JSON.stringify(c.body).includes('"image"') && !JSON.stringify(c.body).includes('base64'), 'text only — no photos sent');
  ok(c.body.messages[0].content.includes('ปลาอยู่ในน้ำเหมือนหนูเลย') && c.body.messages[0].content.includes('ฮ่องกงดิสนีย์แลนด์') && c.body.messages[0].content.includes('ไอติมมิกกี้'), 'facts: quote, place, favourite');
  ok(c.body.system.includes('ห้ามแต่ง') && c.body.system.includes('ฝันดี'), 'prompt: no invented events, ends with good night (Handoff §6)');
  ok(c.body.system.includes('ภาษาเด็ก') && c.body.system.includes('ตื่นเต้น') && c.body.system.includes('สงบ'), 'prompt: little-kid words, exciting, calm at the end');
  ok(c.body.system.includes('ห้ามใช้สำนวนแบบ AI') && c.body.system.includes('วันแสนวิเศษ'), 'prompt: sounds like the parents, no AI clichés');

  await put('/api/b/entries/q-story-0002', { trip: T, day: 2, kind: 'quote', child: 'mimi', text: 'REFUSE' });
  const rr = events(await (await story({ trip: T, day: 2, lang: 'th' })).text());
  ok(rr.at(-1).ev === 'error' && rr.at(-1).data.error === 'refusal' && !(await state()).entries.some((e) => e.id === `${T}.story.d2`), 'refusal → error event, nothing saved');

  await put('/api/b/entries/q-story-0003', { trip: T, day: 3, kind: 'quote', child: 'mimi', text: 'SLOW' });
  const ctl = new AbortController();
  const rs = await story({ trip: T, day: 3, lang: 'th' }, ctl.signal);
  const rd = rs.body.getReader(); await rd.read(); ctl.abort();
  await new Promise((r2) => setTimeout(r2, 1500));
  ok(upstreamClosedEarly && !(await state()).entries.some((e) => e.id === `${T}.story.d3`), 'Stop: request to Claude aborted, nothing saved');

  // the day in a few lines (mode 'sum'): same facts, its own prompt, saved as the day's 'sum' entry; edits upsert the same id
  const before = calls.length;
  const rsum = events(await (await story({ trip: T, day: 1, lang: 'en', mode: 'sum' })).text());
  const cs = calls.at(-1);
  ok(calls.length === before + 1 && rsum.at(-1).ev === 'done' && rsum.at(-1).data.id === `${T}.sum.d1`, 'summary: streamed, then done with the day\'s sum id');
  ok(cs.body.system.includes('2–3 sentences') && cs.body.system.includes('only the facts') && cs.body.system.includes('AI-sounding') && cs.body.max_tokens === 1000 && cs.body.messages[0].content.includes('Hong Kong Disneyland'), 'summary: own prompt, same facts (en)');
  const sumRow = (await state()).entries.find((e) => e.id === `${T}.sum.d1`);
  ok(sumRow && sumRow.kind === 'sum' && sumRow.day === 1 && !sumRow.text.includes('**'), 'summary saved as kind sum on the day');
  ok((await put(`/api/b/entries/${T}.sum.d1`, { trip: T, day: 1, kind: 'sum', text: 'We went to Disneyland.' })).ok
    && (await state()).entries.find((e) => e.id === `${T}.sum.d1`).text === 'We went to Disneyland.', 'summary: a hand edit upserts the same row');
  ok((await story({ trip: T, day: null, lang: 'th', mode: 'sum' })).status === 400 && calls.length === before + 1, 'summary needs a day (whole trip → 400, model not called)');

  // a note for the relatives (mode 'msg'): own prompt, streamed back, never saved
  const nEntries = (await state()).entries.length, bm = calls.length;
  const rmsg = events(await (await story({ trip: T, day: 1, lang: 'th', mode: 'msg' })).text());
  ok(calls.length === bm + 1 && rmsg.at(-1).ev === 'done' && rmsg.at(-1).data.text.includes('ฝันดี') && !rmsg.at(-1).data.id, 'note for the family: streamed, done carries the text');
  ok(calls.at(-1).body.system.includes('คุณตาคุณยาย') && calls.at(-1).body.system.includes('ไม่ใส่ที่อยู่') && calls.at(-1).body.messages[0].content.includes('ปลาอยู่ในน้ำเหมือนหนูเลย'), 'note for the family: own prompt (no addresses), same facts');
  ok((await state()).entries.length === nEntries, 'note for the family: nothing saved on the server');
  ok((await story({ trip: T, day: null, lang: 'th', mode: 'msg' })).status === 400, 'note for the family needs a day');

  // ask the guide: the question travels with excerpts of the book's own manual — never the family's records; nothing saved
  const nE2 = (await state()).entries.length, ba = calls.length;
  const ask = (b) => fetch(BASE + '/api/b/ask', { method: 'POST', headers: H, body: JSON.stringify(b) });
  const ra = events(await (await ask({ trip: T, day: 0, lang: 'th', q: 'ถ้าเด็กหลงทำยังไง' })).text());
  const ca = calls.at(-1), blocks = ca.body.messages[0].content, content = blocks.map((x) => x.text).join('\n');
  ok(Array.isArray(blocks) && blocks[0].cache_control && blocks[0].cache_control.type === 'ephemeral' && !blocks[1].cache_control && blocks[1].text.includes('ถ้าเด็กหลงทำยังไง'), 'ask the guide: the day\'s manual goes first, marked for the prompt cache; the question last');
  ok(calls.length === ba + 1 && ra.at(-1).ev === 'done' && ra.at(-1).data.text, 'ask the guide: streamed answer, then done');
  ok(content.includes('คำถาม: ถ้าเด็กหลงทำยังไง') && content.includes('999') && ca.body.system.includes('ใช้เฉพาะข้อความจากคู่มือ'), 'ask the guide: the manual\'s lost-child text is in the excerpt; manual-only prompt');
  ok(content.length < 20000 && !content.includes('ปลาอยู่ในน้ำเหมือนหนูเลย') && !content.includes('ไอติมมิกกี้') && !content.includes('"image"'), 'ask the guide: a bounded excerpt, no family records, no photos');
  ok((await state()).entries.length === nE2, 'ask the guide: nothing saved');
  ok((await ask({ trip: T, day: 0, lang: 'en', q: '  ' })).status === 400 && calls.length === ba + 1, 'ask the guide: an empty question → 400, model not called');
  const re = events(await (await ask({ trip: T, day: 1, lang: 'en', q: 'Where can we eat dim sum?' })).text());
  ok(re.at(-1).ev === 'done' && calls.at(-1).body.messages[0].content.map((x) => x.text).join(' ').toLowerCase().includes('dim sum') && calls.at(-1).body.system.includes('ONLY the excerpts'), 'ask the guide (en): dim sum places from the manual');

  // both languages: the day's words go to Claude once, each translation is saved on its entry and dropped when the text changes
  const tl = (b) => fetch(BASE + '/api/b/translate', { method: 'POST', headers: H, body: JSON.stringify(b) });
  const bt = calls.length, rt = await tl({ trip: T, day: 1 });
  const ent = async (id) => (await state()).entries.find((e) => e.id === id);
  ok(rt.ok && (await rt.json()).n === 3 && calls.length === bt + 1, 'translate: quote, favourite and summary of day 1 in one call');
  const items = JSON.parse(calls.at(-1).body.messages[0].content);
  ok(items.find((x) => x.text === 'ปลาอยู่ในน้ำเหมือนหนูเลย').to === 'en' && items.find((x) => x.text === 'We went to Disneyland.').to === 'th' && !JSON.stringify(calls.at(-1).body).includes('base64'), 'translate: Thai → English, English → Thai, words only');
  ok((await ent('q-story-0001')).tr === 'en:ปลาอยู่ในน้ำเหมือนหนูเลย' && (await ent(`${T}.sum.d1`)).tr === 'th:We went to Disneyland.', 'translate: saved on each entry');
  ok((await tl({ trip: T, day: 1 })).status === 422 && calls.length === bt + 1, 'translate: nothing new → 422, model not called');
  await put('/api/b/entries/q-story-0001', { trip: T, day: 1, kind: 'quote', child: 'mika', text: 'ปลาอยู่ในน้ำเหมือนหนูเลย', highlight: true });
  await put(`/api/b/entries/${T}.fav.d1`, { trip: T, day: 1, kind: 'fav', text: 'ไอติมช็อกโกแลต' });
  ok((await ent('q-story-0001')).tr && !(await ent(`${T}.fav.d1`)).tr, 'translate: kept when only the star changes, dropped when the text changes');

  // bedtime questions (mode 'talk'): own prompt, saved as the day's talk entry, one question per line
  const btk = calls.length, rtk = events(await (await story({ trip: T, day: 1, lang: 'th', mode: 'talk' })).text());
  const talk = (await state()).entries.find((e) => e.id === `${T}.talk.d1`);
  ok(calls.length === btk + 1 && rtk.at(-1).ev === 'done' && calls.at(-1).body.system.includes('คำถามชวนคุยก่อนนอน 3 ข้อ') && calls.at(-1).body.system.includes('ตื่นเต้น'), 'bedtime questions: own prompt (kid words, exciting), streamed, done');
  ok(talk && talk.kind === 'talk' && talk.text.split('\n').length >= 2 && !talk.text.includes('**'), 'bedtime questions: saved on the day, one per line');

  // the letter to the kids: whole trip only, saved as the trip's letter entry; the PDF's last page carries it
  for (const id of ['q-story-0002', 'q-story-0003']) await fetch(BASE + '/api/b/entries/' + id, { method: 'DELETE', headers: H });   // the mock refuses REFUSE / stalls on SLOW — not for the letter
  const bl = calls.length;
  ok((await story({ trip: T, day: 1, lang: 'th', mode: 'letter' })).status === 400 && calls.length === bl, 'letter: whole trip only (a day → 400, model not called)');
  const rl = events(await (await story({ trip: T, day: null, lang: 'th', mode: 'letter' })).text());
  const letter = (await state()).entries.find((e) => e.id === `${T}.letter.all`);
  ok(rl.at(-1).ev === 'done' && letter && letter.kind === 'letter' && letter.day === null && calls.at(-1).body.system.includes('ถึงมีมี่และมีก้า') && calls.at(-1).body.messages[0].content.includes('ปลาอยู่ในน้ำเหมือนหนูเลย'), 'letter: drafted from the whole trip, saved for the trip');
  ok((await put(`/api/b/entries/${T}.letter.all`, { trip: T, day: null, kind: 'letter', text: 'ถึงมีมี่และมีก้า — พ่อแม่เขียนเอง' })).ok, 'letter: a hand edit saves (no day needed)');
  // what our family likes: the travel notebook of every trip → Claude → saved for both parents
  const lk = () => fetch(BASE + '/api/b/likes', { method: 'POST', headers: H, body: JSON.stringify({ lang: 'th' }) });
  const bk = calls.length;
  ok((await lk()).status === 422 && calls.length === bk, 'likes: an empty notebook → 422, model not called');
  await put('/api/b/reviews/' + `${T}.rev.food.yat-lok`, { trip: T, day: 1, kind: 'food', key: 'yat-lok', name: { en: 'Yat Lok', th: 'ยัดลก' }, rating: 5, tags: ['kidsate'], kids: { mimi: 'love' }, again: true, note: 'ห่านย่างอร่อย เด็กกินได้' });
  const rk = events(await (await lk()).text());
  const saved2 = await (await fetch(BASE + '/api/b/likes', { headers: { cookie: ck } })).json();
  ok(rk.at(-1).ev === 'done' && saved2 && saved2.text && saved2.n === 1 && calls.at(-1).body.messages[0].content.includes('ยัดลก') && calls.at(-1).body.messages[0].content.includes('มีมี่: loved it'), 'likes: the notebook goes to Claude (names, stars, the kids\' verdicts) and the summary is saved');

  // lessons for the next trip (owner, Nov 2026): one book's own reviews, moods and notes → what worked / what did not / try next time, saved for the trip
  { const bl2 = calls.length;
    const rles = events(await (await fetch(`${BASE}/api/b/lessons/${T}`, { method: 'POST', headers: H, body: JSON.stringify({ lang: 'th' }) })).text());
    const les = (await state()).entries.find((e) => e.id === `${T}.lessons.all`), sent = calls.length > bl2 ? calls.at(-1).body : null;
    ok(rles.at(-1).ev === 'done' && les && les.kind === 'lessons' && les.day === null && les.text && les.src === 'ai' && sent && String(sent.system).includes('ทริปหน้าลอง') && sent.messages[0].content.includes('ยัดลก') && !/media\/|\.jpg/.test(sent.messages[0].content),
      'lessons: the book\'s own reviews and notes go to the helper (words only), the lessons are saved for the trip');
    ok((await put(`/api/b/entries/${T}.lessons.all`, { trip: T, day: null, kind: 'lessons', text: 'ได้ผล\n• ยัดลก' })).ok, 'lessons: a hand edit saves'); }
  const vck = (await fetch(BASE + '/v/grandma', { redirect: 'manual' })).headers.get('set-cookie');
  ok(!vck || (await fetch(BASE + '/api/b/story', { method: 'POST', headers: { ...H, cookie: vck.split(';')[0] }, body: '{}' })).status === 403, 'viewer cannot ask for stories');
  ok(!vck || (await fetch(`${BASE}/api/b/lessons/${T}`, { method: 'POST', headers: { ...H, cookie: vck.split(';')[0] }, body: '{}' })).status === 403, 'relatives cannot ask for a trip\'s lessons');
  ok(!vck || (await fetch(BASE + '/api/b/likes', { headers: { cookie: vck.split(';')[0] } })).status === 403, 'relatives cannot read the family-likes summary (it names places from every trip)');

  // browser: the button streams the story into the page and saves it
  const exe = process.env.CHROME || (fs.existsSync(chromium.executablePath()) ? undefined : '/opt/pw-browsers/chromium-1194/chrome-linux/chrome');
  const browser = await chromium.launch({ executablePath: exe, args: ['--no-sandbox'] });
  // every context of this browser opens on the fixed day (test/fixed-day.mjs): the checks below take "before the trip" for granted
  { const fresh = browser.newContext.bind(browser); browser.newContext = async (o) => { const c = await fresh(o); await fixedDay(c); return c; }; }
  const ctx1 = await browser.newContext({ viewport: { width: 390, height: 844 } }); await ctx1.addInitScript(() => localStorage.setItem('mbs_logall', '1'));   // every record-page box on the page
  const page = await ctx1.newPage();
  const errs = []; page.on('pageerror', (e) => errs.push(e.message));
  await page.goto(BASE + '/'); await page.fill('#lcode', CODE); await page.keyboard.press('Enter'); await page.waitForSelector('.shelf');
  await page.goto(`${BASE}/#/t/${T}/log/1/all`); await page.waitForSelector('#storygo');
  await page.click('#storygo');
  await page.waitForFunction(() => document.querySelector('#storytext') && document.querySelector('#storytext').textContent.includes('ฝันดี'));
  await page.waitForFunction(() => !document.querySelector('#storystop') || document.querySelector('#storystop').hidden);
  ok(true, 'browser: story streamed into the record page');
  await page.click('#sumgo');
  await page.waitForFunction(() => !document.querySelector('#sumstop') || document.querySelector('#sumstop').hidden);
  await page.waitForFunction(() => document.querySelector('#sumtext') && document.querySelector('#sumtext').value.includes('ฝันดี'));
  ok(await page.locator('#sumgo').isEnabled(), 'browser: Claude\'s summary lands in the editable box');
  await page.click('#msggo');
  await page.waitForFunction(() => { const b = document.querySelector('#msgsend'); return b && !b.hidden && document.querySelector('#msgtext').value.includes('ฝันดี'); });
  ok(true, 'browser: the note for the family lands in its box with a send button');
  await page.click('#talkgo');
  await page.waitForFunction(() => !document.querySelector('#talkstop') || document.querySelector('#talkstop').hidden);
  await page.waitForFunction(() => { const x = document.querySelector('#talktext'); return x && !x.hidden && x.textContent.includes('ฝันดี'); });
  ok(true, 'browser: bedtime questions written on the record page');
  await page.goto(`${BASE}/#/kid/mimi`); await page.waitForSelector('.kiddays');
  await page.click('.kiddays button[data-v="1"]');
  await page.waitForSelector('[data-v="#/kid/mimi/talk"]', { state: 'attached' });
  await page.goto(`${BASE}/#/kid/mimi/talk`); await page.waitForSelector('.kidtalk .qcard');
  await page.locator('.kidtalk .qcard').first().click();
  ok(await page.locator('.kidtalk .qcard').count() >= 2 && await page.locator('.kidtalk .qcard[aria-pressed="true"]').count() === 1, 'kid mode: 💬 Let\'s talk shows the questions as cards; a tap reads one');
  await page.goto(`${BASE}/#/t/${T}/today/1`); await page.waitForSelector('#askq');
  await page.locator('.ask .chip').first().click();
  await page.waitForFunction(() => { const a = document.querySelector('#askans'); return a && !a.hidden && a.textContent.includes('ฝันดี') && document.querySelector('#askstop').hidden; });
  ok(await page.inputValue('#askq') !== '', 'browser: a suggestion chip asks the guide and the answer shows on the Today page');
  // no signal: the same box answers from the manual on the phone (the book's own search), without Claude
  const nCalls = calls.length;
  await page.context().setOffline(true);
  await page.fill('#askq', 'ถ้าเด็กหลงทำยังไง'); await page.press('#askq', 'Enter');
  await page.waitForFunction(() => { const a = document.querySelector('#askans'); return a && a.textContent.includes('📴') && a.querySelector('.sres a'); });
  ok(calls.length === nCalls && (await page.textContent('#askans .sres')).includes('999'), 'offline: the lost-child section of the manual is offered (no Claude call)');
  await page.context().setOffline(false);
  // the trip's spending: per currency (never converted), by category with bars, day by day, biggest items
  for (const [id, day, amount, cur, cat, note] of [['sp-t-01', 0, 120, 'HKD', 'food', 'dim sum'], ['sp-t-02', 0, 60, 'HKD', 'transport', 'taxi'], ['sp-t-03', 1, 800, 'HKD', 'tickets', 'Disneyland'], ['sp-t-04', 1, 300, 'THB', 'food', 'airport']])
    await put('/api/b/spend/' + id, { trip: T, day, amount, cur, cat, note });
  await page.goto(`${BASE}/#/t/${T}`); await page.reload(); await page.waitForSelector('.tile.t-spend');
  await page.click('.tile.t-spend'); await page.waitForSelector('.spsum');
  const sp = await page.textContent('main');
  ok(await page.locator('.spsum').count() === 2 && await page.locator('.spsum').first().locator('.spbars li').count() === 3 && await page.locator('.spdays li').count() === 2, 'spending: one block per currency, a bar per category, a row per day');
  ok(/Disneyland/.test(await page.textContent('.blk:last-child .items li:first-child')) && !/THB\s*1,?28/.test(sp), 'spending: biggest item first; currencies never added together');
  // the 21:30 reminder opens the record page at tonight's Claude panel: every Claude button of the day in one place, after the recording
  await page.goto(`${BASE}/#/t/${T}/log/1/ai`); await page.waitForSelector('#aipanel.flash');
  // the record page is a page a step now: the 21:30 link opens the helper's step on its own, its boxes in the order they are used
  const order = await page.evaluate(() => { const y = (q) => document.querySelector(q).getBoundingClientRect().top; return !document.querySelector('#qtext') && y('#aipanel') < y('.sumblk') && y('.sumblk') < y('#storyblk') && y('#storyblk') < y('.talkblk') && y('.talkblk') < y('.msgblk'); });
  ok(order && await page.locator('.lgstep[data-step="ai"]').count() === 1 && await page.locator('.lgqs .plqd.now').count() === 1, 'record page: the 21:30 link opens the helper\'s step alone, the panel then its boxes in the order they are used');
  ok(await page.locator('#aipanel .aistep').count() === 6 && await page.locator('#aiall').isDisabled() && (await page.textContent('#aiall')).includes('All done'), 'panel: six steps (no photos today), summary/story/questions already done → nothing for "do it all"');
  ok(!(await page.textContent('.talkblk')).includes('never photos') && (await page.locator('#aipanel .ainote').count()) === 1, 'panel: the privacy note lives once, behind ⓘ');
  await page.click('#aipanel [data-k="talk"]');
  ok(await page.locator('.talkblk.flash').count() === 1, 'evening link: three Claude buttons on top; a tap jumps to its block');
  // sound words in a bedtime story: drawn big, a sound + sparkles when the reader gets there; the last page stays quiet
  await put(`/api/b/entries/${T}.story.d2`, { trip: T, day: 2, kind: 'story', text: 'ว้าว! เครื่องบินบิน ฟิ้ว~ ไปเลย\nเราไปจากกรุงเทพฯ กินขนมปัง\nแล้วก็ ตูม! ฝันดีนะ' });
  await page.goto(`${BASE}/#/t/${T}/book`); await page.reload(); await page.waitForSelector('#d2');
  await page.locator(`#d2 [data-a="bedtime"]`).first().click(); await page.waitForSelector('#bedtime .bttext');
  await page.waitForFunction(() => typeof bt !== 'undefined' && bt && bt.sfx >= 1, null, { timeout: 8000 });
  ok(await page.locator('#bedtime .sfxw').count() === 2 && (await page.locator('#bedtime .sfxw').allTextContents()).join(',') === 'ว้าว,ฟิ้ว', 'bedtime: sound words drawn big and played on page 1');
  await page.click('[data-a="btnext"]'); await page.click('[data-a="btnext"]');
  ok(await page.locator('#bedtime .sfxw').count() === 0 && (await page.textContent('#bedtime .bttext')).includes('ตูม'), 'bedtime: the last page stays quiet (no effect on ตูม)');
  await page.click('[data-a="btprev"]');
  ok(await page.locator('#bedtime .sfxw').count() === 0, 'bedtime: "ขนมปัง" and "กรุงเทพฯ" are not sound words');
  await page.click('[data-a="btclose"]');
  await page.goto(`${BASE}/#/t/${T}/book`); await page.waitForSelector('#d1');
  ok(await page.locator('#d1 .call.pick', { hasText: 'ฝันดี' }).count() === 1, 'book: bedtime story on the day page');
  ok(await page.locator('#d1 .daysum').count() === 1, 'book: the day summary leads the day page');
  ok(await page.locator('#d1 .tr', { hasText: 'en:ปลาอยู่ในน้ำเหมือนหนูเลย' }).count() >= 1 && await page.locator('#d1 .daysum .tr').count() === 0, 'book: the translation under the quote; the re-written summary lost its old one');
  ok(await page.inputValue('#lettertext') === 'ถึงมีมี่และมีก้า — พ่อแม่เขียนเอง', 'book: the letter box holds the saved letter');
  await page.goto(`${BASE}/#/print/${T}`); await page.waitForSelector('.letterp');
  ok((await page.textContent('.letterp')).includes('พ่อแม่เขียนเอง'), 'PDF route: the letter is a page before the back cover');
  await page.goto(`${BASE}/#/notebook`); await page.waitForSelector('#likestext:not([hidden])');
  ok(await page.locator('#likesgo').count() === 1, 'notebook: the saved family-likes summary shows, with a button to sum up again');
  ok(errs.length === 0, 'no page errors ' + errs.join(' | '));

  // daily cap (STORY_DAILY=18 here, every Claude button together): the 18th model call goes through, the 19th is refused before Claude is called
  ok(calls.length === 17 && events(await (await story({ trip: T, day: 1, lang: 'th' })).text()).at(-1).ev === 'done', `daily cap: 18th call of the day still written (${calls.length} before it)`);
  const capped = await story({ trip: T, day: 1, lang: 'th' });
  ok(capped.status === 429 && (await capped.json()).error === 'limit' && calls.length === 18, 'daily cap: 19th call refused with 429, model not called');
  ok((await story({ trip: T, day: 0, lang: 'th' })).status === 422, 'daily cap: an empty day still answers 422 (nothing counted)');
  // Claude usage card: today's calls (counted in Postgres) and the tokens the finished calls used
  const use = await (await fetch(BASE + '/api/b/ai', { headers: { cookie: ck } })).json();
  ok(use.limit === 18 && use.today.calls === 18 && use.days30.calls === 18, `usage: today ${use.today.calls}/${use.limit} calls counted`);
  ok(use.today.tout > 0 && use.today.tin > 0 && use.usd30 === null, 'usage: tokens added from each finished call; no price guessed when none is set');
  ok(!vck || (await fetch(BASE + '/api/b/ai', { headers: { cookie: vck.split(';')[0] } })).status === 403, 'usage: relatives cannot see it');

  // ---- tomorrow in five lines · the morning memory game · the book's foreword (a fresh day's cap for these)
  { const db = new Client({ connectionString: u.toString() }); await db.connect(); await db.query('UPDATE ai_usage SET calls=0'); await db.end(); }
  const bn = calls.length;
  ok((await story({ trip: T, day: 5, lang: 'th', mode: 'next' })).status === 400 && calls.length === bn, 'tomorrow: no tomorrow after the last day (400, model not called)');
  const rn = events(await (await story({ trip: T, day: 1, lang: 'th', mode: 'next' })).text());
  const nc = calls.at(-1).body.messages[0].content;
  ok(rn.at(-1).ev === 'done' && rn.at(-1).data.text && !rn.at(-1).data.id && !(await state()).entries.some((e) => e.kind === 'next'), 'tomorrow: streamed, never saved');
  ok(nc.includes('พรุ่งนี้: วันที่ 3') && /\d\d:\d\d /.test(nc) && nc.includes('วันนี้เป็นยังไง') && nc.includes('ปลาอยู่ในน้ำเหมือนหนูเลย') && calls.at(-1).body.system.includes('แผนสำรอง') && calls.at(-1).body.system.includes('ห้ามแต่งเวลา'), 'tomorrow: tomorrow\'s timeline + how today went go to Claude; the prompt asks for times, bag, rain plan, naps — nothing invented');
  const rq = events(await (await story({ trip: T, day: 1, lang: 'th', mode: 'mquiz' })).text());
  const mq = (await state()).entries.find((e) => e.id === `${T}.mquiz.d1`), qs = mq ? JSON.parse(mq.text) : [];
  ok(rq.at(-1).ev === 'done' && mq && mq.kind === 'mquiz' && qs.length === 2 && qs.every((x) => x.a.length === 3 && x.a[x.ok] && ['ในน้ำ', 'ดิสนีย์'].includes(x.a[x.ok].t)), 'memory game: saved on the day as picture questions; a broken item is dropped; the right answer is kept after shuffling');
  ok(!calls.at(-1).body.system.includes('ห้ามใช้สำนวนแบบ AI') && calls.at(-1).body.system.includes('JSON'), 'memory game: a JSON prompt (no "sound like the parents" tail)');
  ok((await story({ trip: T, day: 1, lang: 'th', mode: 'fore' })).status === 400, 'foreword: whole trip only');
  const rf = events(await (await story({ trip: T, day: null, lang: 'th', mode: 'fore' })).text());
  const fw = (await state()).entries.find((e) => e.id === `${T}.fore.all`);
  ok(rf.at(-1).ev === 'done' && fw && fw.kind === 'fore' && fw.day === null && calls.at(-1).body.system.includes('คำนำ') && calls.at(-1).body.max_tokens === 2000, 'foreword: drafted from the whole trip, saved for the book');
  ok((await put(`/api/b/entries/${T}.fore.all`, { trip: T, day: null, kind: 'fore', text: 'ทริปนี้เราไปฮ่องกง — พ่อแม่เขียนเอง' })).ok, 'foreword: a hand edit saves (no day needed)');
  // ---- look at today's photos (PHOTO_AI=1 here): the day's unseen thumbnails go once, with the day's stop names; caption/tags/place come back
  { const sharp = createRequire(import.meta.url)('sharp');
    const jpg = async (c) => sharp({ create: { width: 1600, height: 1200, channels: 3, background: c } }).jpeg().toBuffer();
    const up = async (id, color, extra = '') => (await fetch(`${BASE}/api/b/media/${id}?trip=${T}&day=1${extra}`, { method: 'PUT', headers: { 'x-mb': '1', cookie: ck, 'content-type': 'image/jpeg' }, body: await jpg(color) })).ok;
    ok(await up('ph-ai-0001', '#3b82f6') && await up('ph-ai-0002', '#ef4444', '&caption=' + encodeURIComponent('แม่เขียนเอง')), 'photos: two uploaded on day 1, one with the parents\' caption');
    const look = (b) => fetch(BASE + '/api/b/photos/ai', { method: 'POST', headers: H, body: JSON.stringify(b) });
    ok((await state()).features.photoAi === true, 'photos: the feature is on with PHOTO_AI=1');
    const bp = calls.length, rp = await look({ trip: T, day: 1, lang: 'th' }), jp = await rp.json();
    ok(rp.ok && jp.n === 2 && jp.left === 0 && calls.length === bp + 1, `photos: one call for the two photos (n=${jp.n}, left=${jp.left})`);
    const pc = calls.at(-1).body, blocks = pc.messages[0].content, imgs = blocks.filter((x) => x.type === 'image'), txt = blocks.filter((x) => x.type === 'text').map((x) => x.text).join('\n');
    ok(imgs.length === 2 && imgs.every((x) => x.source.type === 'base64' && x.source.media_type === 'image/jpeg' && x.source.data.length < 120000), 'photos: two small JPEG thumbnails travel (never the full file)');
    ok(txt.includes('STOPS:') && txt.includes('ฮ่องกงดิสนีย์แลนด์') && txt.includes('id: ph-ai-0001') && !txt.includes('ปลาอยู่ในน้ำเหมือนหนูเลย') && !txt.includes('ไอติม'), 'photos: the day\'s stop names go along, the family\'s words do not');
    ok(pc.system.includes('"cap"') && pc.system.includes('เด็กๆ') && pc.system.includes('ห้ามเรียกชื่อ') && pc.system.includes('ห้ามใช้สำนวนแบบ AI'), 'photos: prompt — no names, no guessing, sounds like the parents');
    const med = async (id) => (await state()).media.find((m) => m.id === id);
    const m1 = await med('ph-ai-0001'), m2 = await med('ph-ai-0002');
    ok(m1.caption === 'เด็กๆ ยิ้ม หน้าปราสาท' && m1.ai === true && m1.tags.join(',') === 'kids,character' && m1.place === 'Hong Kong Disneyland', `photos: caption cleaned, tags only from the list, place from the stops (${JSON.stringify([m1.caption, m1.tags, m1.place])})`);
    ok(m2.caption === 'แม่เขียนเอง' && m2.tags.join(',') === 'food' && m2.place === '' && m2.ai === true, 'photos: the parents\' caption is kept; a place not in the list is dropped');
    ok(jp.starred === 1 && m1.highlight === true && m2.highlight === false, `photos: Claude's best pick gets the ⭐ on a day without one (only a real true counts; starred=${jp.starred})`);
    ok(pc.system.includes('"best"') && pc.system.includes('รูปเด่น'), 'photos: the prompt asks for the day\'s best photos');
    ok((await look({ trip: T, day: 1, lang: 'th' })).status === 422 && calls.length === bp + 1, 'photos: nothing unseen → 422, model not called');
    await fetch(BASE + '/api/b/media/ph-ai-0001', { method: 'PATCH', headers: H, body: JSON.stringify({ highlight: false }) });
    await fetch(BASE + '/api/b/media/ph-ai-0002', { method: 'PATCH', headers: H, body: JSON.stringify({ highlight: true }) });
    const again = await look({ trip: T, day: 1, lang: 'en', all: true }), ja = await again.clone().json();
    ok(ja.starred === 0 && (await med('ph-ai-0001')).highlight === false && (await med('ph-ai-0002')).highlight === true, 'photos: the parents\' own ⭐ wins — Claude stars nothing on a day that has one');
    ok(again.ok && calls.length === bp + 2 && calls.at(-1).body.messages[0].content.filter((x) => x.type === 'image').length === 2, 'photos: "look again" sends the whole day once more');
    ok((await look({ trip: T, day: null, lang: 'th' })).status === 400 && (await look({ trip: T, day: 0, lang: 'th' })).status === 422, 'photos: needs a day; a day without photos → 422');
    const patch = (id, b) => fetch(BASE + '/api/b/media/' + id, { method: 'PATCH', headers: H, body: JSON.stringify(b) });
    ok((await patch('ph-ai-0002', { tags: ['Food', ' ride ', 'our own', 'food'], place: 'ไทม์สแควร์' })).ok && (await med('ph-ai-0002')).tags.join(',') === 'food,ride,our own' && (await med('ph-ai-0002')).place === 'ไทม์สแควร์', 'photos: the parents edit tags and place by hand');
    ok((await patch('ph-ai-0002', { tags: 'food' })).status === 400 && (await patch('ph-ai-0002', { tags: Array(11).fill('x') })).status === 400, 'photos: tags must be a short list');
    // a place the parents gave (the record page's "where was it?" chips, or the lightbox) is theirs: "look again" would have emptied it (the mock answers a place that is not a stop)
    const lookAgain = await look({ trip: T, day: 1, lang: 'en', all: true });
    ok(lookAgain.ok && (await med('ph-ai-0002')).place === 'ไทม์สแควร์' && (await med('ph-ai-0001')).place === 'Hong Kong Disneyland', 'photos: the helper never overwrites a place the parents gave');
    ok(!vck || (await fetch(BASE + '/api/b/photos/ai', { method: 'POST', headers: { ...H, cookie: vck.split(';')[0] }, body: '{}' })).status === 403, 'photos: relatives cannot send photos to Claude');
    ok(!vck || (await (await fetch(BASE + '/api/b/state', { headers: { cookie: vck.split(';')[0] } })).json()).media.find((m) => m.id === 'ph-ai-0001').tags.includes('kids'), 'photos: relatives see the tags in the book'); }
  { const P = createRequire(import.meta.url)('../server/story.js').parseQuiz;
    ok(P('no json here') === null && P('[{"q":"x","a":[{"t":"a"}],"ok":0}]') === null && P('[{"q":"x","a":[{"t":"a"},{"t":"b"}],"ok":1}]')[0].a.length === 2, 'memory game parser: no JSON or too few answers → nothing kept'); }
  { const b2 = await chromium.launch({ executablePath: exe, args: ['--no-sandbox'] }); const ctx2 = await b2.newContext({ viewport: { width: 390, height: 844 } }); await fixedDay(ctx2); await ctx2.addInitScript(() => localStorage.setItem('mbs_logall', '1')); const pg2 = await ctx2.newPage();
    // the sign-in race (CI flake, Nov 2026): Enter and the pad's own submit 180 ms after the last digit both fire; while the state is slow to load, only one login may go
    let logins = 0; pg2.on('request', (q) => { if (q.url().endsWith('/api/login')) logins++; });
    await pg2.route('**/api/b/state*', async (rt) => { await new Promise((r) => setTimeout(r, 700)); await rt.continue(); });
    await pg2.goto(BASE + '/'); await pg2.waitForSelector('#lf'); await pg2.fill('#lname', 'Mum'); await pg2.fill('#lcode', CODE); await pg2.keyboard.press('Enter'); await pg2.waitForSelector('.shelf');
    await pg2.waitForTimeout(300); await pg2.unroute('**/api/b/state*');
    ok(logins === 1, `sign-in: Enter and the pad's own submit send one login while the shelf loads (sent ${logins})`);
    await pg2.goto(`${BASE}/#/t/${T}/book`); await pg2.waitForSelector('#foretext');
    ok(await pg2.inputValue('#foretext') === 'ทริปนี้เราไปฮ่องกง — พ่อแม่เขียนเอง' && await pg2.locator('#forego').count() === 1, 'book: the foreword box holds the saved foreword, with a Claude draft button');
    await pg2.goto(`${BASE}/#/print/${T}`); await pg2.waitForSelector('.forep');
    ok(await pg2.evaluate(() => { const p = [...document.querySelectorAll('section.pg')].map((x) => x.className); const c = p.findIndex((x) => /\bcover\b/.test(x)), f = p.findIndex((x) => /\bforep\b/.test(x)); return c >= 0 && f === c + 1; }), 'PDF route: the foreword is the first page after the cover');
    await pg2.goto(`${BASE}/#/t/${T}/today/1`); await pg2.waitForSelector('#nextgo');
    ok(await pg2.locator('.nextblk').count() === 1, 'today page: the "ready for tomorrow" button for grown-ups');
    await pg2.goto(`${BASE}/#/t/${T}/log/1/all`); await pg2.waitForSelector('#mquiztext:not([hidden])');
    ok((await pg2.textContent('#mquiztext')).includes('✓'), 'record page: the memory game is listed with its right answers for the grown-ups');
    // look at today's photos: the block counts what Claude has seen; a third photo makes the button live, a press sends it and the page redraws
    ok(await pg2.locator('.phaiblk').count() === 1 && (await pg2.textContent('.phaiblk h3')).includes('2/2') && await pg2.locator('#phaigo').isDisabled(), 'record page: "Claude looks at today\'s photos" shows 2/2 seen, nothing new to send');
    await fetch(`${BASE}/api/b/media/ph-ai-0003?trip=${T}&day=1`, { method: 'PUT', headers: { 'x-mb': '1', cookie: ck, 'content-type': 'image/jpeg' }, body: await createRequire(import.meta.url)('sharp')({ create: { width: 800, height: 600, channels: 3, background: '#22c55e' } }).jpeg().toBuffer() });
    await pg2.reload(); await pg2.waitForSelector('#phaigo:not([disabled])');
    await pg2.click('#phaigo');
    await pg2.waitForFunction(() => document.querySelector('.phaiblk h3') && document.querySelector('.phaiblk h3').textContent.includes('3/3'));
    ok(true, 'record page: a press sends the new photo and the block shows 3/3 seen');
    await pg2.goto(`${BASE}/#/t/${T}/log/1/ai`); await pg2.waitForSelector('#aipanel.flash');
    await pg2.click('#aipanel .aistep >> nth=0');
    ok(await pg2.locator('#aipanel .aistep').count() === 7 && (await pg2.locator('#aipanel .aistep').first().textContent()).includes('👀') && (await pg2.locator('#aipanel .aistep').first().textContent()).includes('3/3') && await pg2.locator('.phaiblk.flash').count() === 1, 'panel: on a day with photos, "Photos" is the first step (3/3 seen) and jumps to its box');
    // "do it all" on a fresh day: photos → summary → story → questions, one Claude call each, each saved where its own button saves it
    await put('/api/b/entries/q-allday-0001', { trip: T, day: 4, kind: 'quote', child: 'mimi', text: 'ม้าหมุนสีชมพู' });
    await fetch(`${BASE}/api/b/media/ph-all-0001?trip=${T}&day=4`, { method: 'PUT', headers: { 'x-mb': '1', cookie: ck, 'content-type': 'image/jpeg' }, body: await createRequire(import.meta.url)('sharp')({ create: { width: 900, height: 600, channels: 3, background: '#f59e0b' } }).jpeg().toBuffer() });
    // after a reload the phone draws its stored copy first (this day without the photo just uploaded: three steps), then the fresh state — wait for the
    // count the check is about, never one look at the first render (CI read "3 steps" here once, Nov 2026)
    const aiallSays = async (n) => { await pg2.waitForFunction((x) => { const b = document.querySelector('#aiall'); return b && !b.disabled && b.textContent.includes(x); }, String(n), { timeout: 15000 }).catch(() => {}); return (await pg2.textContent('#aiall')).trim(); };
    await pg2.goto(`${BASE}/#/t/${T}/log/4/all`); await pg2.reload(); await pg2.waitForSelector('#aiall:not([disabled])');
    { const txt = await aiallSays(4); ok(txt.includes('4'), `do it all: the button says it will use 4 Claude calls (${txt})`); }
    const c0 = calls.length;
    await pg2.click('#aiall');
    await pg2.waitForFunction(() => { const b = document.querySelector('#aiall'); return b && b.disabled && !b.getAttribute('aria-busy') && /All done/.test(b.textContent); }, null, { timeout: 30000 });
    const st4 = await state(), e4 = (k) => st4.entries.some((e) => e.kind === k && e.day === 4);
    ok(calls.length === c0 + 4 && st4.media.find((m) => m.id === 'ph-all-0001').ai && e4('sum') && e4('story') && e4('talk'), `do it all: four calls in turn — photos seen, summary, story and questions saved (${calls.length - c0} calls)`);
    ok(calls.slice(c0).map((c) => (c.body.messages[0].content.some ? (c.body.messages[0].content.some((x) => x.type === 'image') ? 'photo' : 'text') : 'text')).join(',') === 'photo,text,text,text', 'do it all: the photos go first, so their captions feed the rest');
    ok(/(Photo|รูป): /.test(calls.at(-2).body.messages[0].content), 'do it all: the story is written with the photo captions among its facts');
    // a day of 13 photos: "do it all" sees them in two rounds of up to 12 (the button counts both), then the three text calls
    const sharp2 = createRequire(import.meta.url)('sharp');
    for (let k = 0; k < 13; k++) await fetch(`${BASE}/api/b/media/ph-many-${String(k).padStart(4, '0')}?trip=${T}&day=3&at=${Date.now() - (13 - k) * 60000}`, { method: 'PUT', headers: { 'x-mb': '1', cookie: ck, 'content-type': 'image/jpeg' }, body: await sharp2({ create: { width: 640, height: 480, channels: 3, background: `hsl(${k * 27},70%,55%)` } }).jpeg().toBuffer() });
    await pg2.goto(`${BASE}/#/t/${T}/log/3/all`); await pg2.reload(); await pg2.waitForSelector('#aiall:not([disabled])');
    { const txt = await aiallSays(5); ok(txt.includes('5'), `do it all: 13 unseen photos count as two calls, five in all (${txt})`); }
    const c1 = calls.length;
    await pg2.click('#aiall');
    await pg2.waitForFunction(() => { const b = document.querySelector('#aiall'); return b && b.disabled && !b.getAttribute('aria-busy') && /All done/.test(b.textContent); }, null, { timeout: 40000 });
    const imgs3 = calls.slice(c1).map((c) => (Array.isArray(c.body.messages[0].content) ? c.body.messages[0].content.filter((x) => x.type === 'image').length : 0));
    ok(calls.length === c1 + 5 && imgs3.join(',') === '12,1,0,0,0' && (await state()).media.filter((m) => m.day === 3 && m.ai).length === 13, `do it all: photos in rounds of 12 + 1, then summary, story, questions (${imgs3.join(',')})`);
    // the book's search finds photos by tag (its key, its Thai or English name), by caption and by place
    await pg2.goto(`${BASE}/#/t/${T}/search`); await pg2.waitForSelector('#bookq');
    await pg2.fill('#bookq', 'food'); await pg2.waitForSelector('.sphotos .mosaic button');
    ok(await pg2.locator('.sphotos [data-v="ph-ai-0002"]').count() === 1 && await pg2.locator('.sphotos [data-v="ph-ai-0001"]').count() === 0, 'search: a tag finds its photos (food → the dim sum photo only)');
    await pg2.fill('#bookq', 'อาหาร'); await pg2.waitForTimeout(200);
    ok(await pg2.locator('.sphotos [data-v="ph-ai-0002"]').count() === 1, 'search: the tag\'s Thai name finds it too');
    await pg2.fill('#bookq', 'ปราสาท'); await pg2.waitForTimeout(200);
    ok(await pg2.locator('.sphotos [data-v="ph-ai-0001"]').count() === 1, 'search: a word of the caption finds the photo');
    await pg2.locator('.sphotos [data-v="ph-ai-0001"]').click(); await pg2.waitForSelector('#lb:not([hidden]) .stage img');
    ok(true, 'search: a found photo opens in the photo viewer');
    await pg2.click('[data-lb="close"]');
    await pg2.goto(`${BASE}/#/t/${T}/book`); await pg2.waitForSelector('#d1 .phgrp');
    ok(await pg2.locator('#d1 .phgrp').count() === 2 && (await pg2.locator('#d1 .phgrp .label').first().textContent()).includes('Hong Kong Disneyland'), 'book: the day\'s photos grouped by stop, the placed ones first');
    await pg2.goto(`${BASE}/#/t/${T}`); await pg2.waitForSelector('.tile.t-photos');
    await pg2.click('.tile.t-photos'); await pg2.waitForSelector('#phtags');
    await pg2.click('#phtags [data-v="food"]');
    const nFood = (await state()).media.filter((m) => (m.tags || []).includes('food')).length;
    ok(nFood >= 1 && await pg2.locator('#phlist .mosaic button:visible').count() === nFood && await pg2.locator('#phlist [data-v="ph-ai-0001"]:visible').count() === 0 && await pg2.locator('#phtags [data-v="food"][aria-pressed="true"]').count() === 1, `photos by tag: the food chip shows exactly the ${nFood} food photos, in place`);
    await pg2.locator('#phlist .mosaic button:visible').first().click(); await pg2.waitForSelector('#lbtags');
    ok((await pg2.inputValue('#lbtags')).includes('food') && await pg2.locator('#lb .tags img.emi[alt="🍜"]').count() === 1, 'lightbox: tags and place shown (🍜 drawn by the library picture) and editable');
    await b2.close(); }
  // ---- a book from a PDF (#/import): a tiny PDF whose made-up "manual" has private-looking lines that must never reach the mock
  { const db = new Client({ connectionString: u.toString() }); await db.connect(); await db.query('UPDATE ai_usage SET calls=0'); await db.end(); }
  const pdfOf = (lines) => {   // the smallest PDF that pdftotext reads: one page, Helvetica, one line per Tj
    const content = `BT /F1 11 Tf 40 780 Td 13 TL ${lines.map((l) => `(${l.replace(/[()\\]/g, '\\$&')}) Tj T*`).join(' ')} ET`;
    const objs = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
      `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
    let out = '%PDF-1.4\n'; const offs = [];
    objs.forEach((o, i) => { offs.push(Buffer.byteLength(out)); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
    const xref = Buffer.byteLength(out);
    out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map((o) => String(o).padStart(10, '0') + ' 00000 n \n').join('')}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    return Buffer.from(out, 'latin1');
  };
  const FAKE = { pnr: 'ZZ9ZZ9', tripcom: '1111222233334444', eticket: '999-0000000001', hotel: '5555666677778888', baht: '12,345', ref: 'QX7KLM', conf: 'HB4471', resv: 'TQ9302' };   // invented values, not any real booking
  const manualLines = ['THE TEST HOP - Trip Operations Manual', 'Day 1 - Wed 10 Mar 2027 - Test Square, breakfast 09:00', 'Day 2 - Thu 11 Mar 2027 - Super Fun Zone opens 11:00',
    `Flights TG 123 - PNR ${FAKE.pnr} - Trip.com ${FAKE.tripcom} - e-tickets ${FAKE.eticket}`, `Hotel booking ${FAKE.hotel} - paid ${FAKE.baht} baht`, `Front desk: show booking ref ${FAKE.ref} at check-in`, `Ferry confirmation number ${FAKE.conf}`, `Dinner reservation code: ${FAKE.resv}`, 'Children: born 2023-06 - allergies none', 'Emergency 999 - Test Inn, 1 Test St - restaurants: Test Noodles MOP 50',
    ...Array.from({ length: 40 }, (_, i) => `Line ${i} of filler text so the manual is long enough to count as a real document with many words in it.`)];
  const pdf = pdfOf(manualLines);
  const IH = { 'x-mb': '1', cookie: ck, 'content-type': 'application/pdf' };
  ok((await fetch(BASE + '/api/b/import?slug=test-hop', { method: 'POST', headers: { ...IH, cookie: vck.split(';')[0] }, body: pdf })).status === 403, 'import: relatives cannot start one');
  ok((await fetch(BASE + '/api/b/import?slug=Bad Slug', { method: 'POST', headers: IH, body: pdf })).status === 400, 'import: a bad book id is refused');
  ok((await fetch(BASE + '/api/b/import?slug=hk-macau-2026', { method: 'POST', headers: IH, body: pdf })).status === 409, 'import: an existing book id is refused');
  ok((await fetch(BASE + '/api/b/import?slug=test-hop', { method: 'POST', headers: IH, body: Buffer.from('not a pdf at all '.repeat(200)) })).status === 400, 'import: not a PDF → 400');
  const st = await fetch(BASE + '/api/b/import?slug=test-hop', { method: 'POST', headers: IH, body: pdf });
  ok(st.status === 202 && (await st.json()).job, 'import: a PDF starts a job (202)');
  ok((await fetch(BASE + '/api/b/import?slug=test-hop-2', { method: 'POST', headers: IH, body: pdf })).status === 409, 'import: one job at a time (409 busy)');
  let imp;
  for (let i = 0; i < 120; i++) { imp = await (await fetch(BASE + '/api/b/import', { headers: { cookie: ck } })).json(); if (imp.job.status !== 'running') break; await new Promise((r) => setTimeout(r, 250)); }
  ok(imp.job.status === 'done' && imp.job.draft && imp.job.draft.slug === 'test-hop' && imp.job.draft.days === 2, `import: job done → a draft (${imp.job.status}: ${(imp.job.log || []).at(-1)})`);
  ok(importCalls.map((c) => c.step).join(',') === 'top,info,restlist,restareas,restnames,rest,rest,kids,kids,extras,passport,thai', `import: the model calls in order — structure, guide, restaurant names, rows, the retry for the missing row, kids, extras, Thai (${importCalls.map((c) => c.step).join(',')})`);
  const sent = importCalls.map((c) => c.system + c.user).join('\n');
  ok(sent.includes('Test Square') && sent.includes('Super Fun Zone') && sent.includes('Test Noodles'), 'import: the manual\'s text reached the model');
  ok(!Object.values(FAKE).some((v) => sent.includes(v)) && !/born 2023|allergies/.test(sent), 'import: PNR, booking numbers and references, confirmation and reservation codes, e-tickets, the baht amount, birth and allergy lines never reached the model');
  ok(importCalls[1].system.includes('cache_control') && JSON.parse(importCalls[0].system)[1].text.startsWith('<manual>'), 'import: the manual rides as one cached system block');
  ok(imp.drafts.length === 1 && imp.drafts[0].slug === 'test-hop' && imp.drafts[0].days === 2 && typeof imp.drafts[0].cost.usd === 'number', 'import: the draft is listed with its size and cost');
  const d0 = imp.drafts[0] || {};
  ok(d0.seed === undefined && d0.cover && Array.isArray(d0.toc) && d0.toc.length === 2 && d0.peek && d0.peek.stops > 0 && d0.peek.restaurants > 0 && d0.peek.firsts >= 3 && d0.peek.words >= 3 && d0.peek.wild >= 1, `import: the list carries the cover, the contents and the peek counts, never the seed (${JSON.stringify(d0.peek)})`);
  const dr = await (await fetch(BASE + '/api/b/import/' + imp.drafts[0].id, { headers: { cookie: ck } })).json();
  ok(dr.seed && dr.seed.slug === 'test-hop' && dr.seed.days.length === 2 && dr.seed.days[1].plan[2].t === '11:00' && dr.seed.days[0].title.th === 'ไทย: Day 1 of the test' && dr.seed.days[0].tale.scenes.length === 1 && dr.seed.theme.art === '' && dr.seed.passport.guides[0].art === '/art/guides/kiki.svg', 'import: the seed has the days, the Thai, the kids\' pages, no drawn art and the generic guides');
  const rg = dr.seed.info.restaurants.groups;
  ok(rg.length === 2 && rg[0].items.map((x) => x.name).join(',') === 'Test Noodles,Test Dumplings' && rg[0].items[1].what && rg[0].items[1].what.th.startsWith('ไทย:') && rg[1].kind === 2 && rg[1].items[0].name === 'Test Tarts' && dr.seed.info.emergency[0].tel === '999', 'import: every listed restaurant has its row (the missing one came back on the retry), areas and kinds kept, pocket guide in the seed');
  const px = dr.seed.passport, fx = dr.seed.firsts_catalog;
  ok(dr.seed.info.wild.length === 2 && dr.seed.info.wild[1].emo === '🦀' && dr.seed.info.wildLabel.short.th === 'สัตว์', 'import: animals & friends to spot, with their label');
  ok(fx.length === 3 && fx.map((f) => f.key).join(',') === 'ferry,tram,tart', 'import: the trip\'s own firsts (a broken one and a duplicate key dropped)');
  const wl = px.lists.find((l) => l.key === 'words'), fl = px.lists.find((l) => l.key === 'food');
  ok(wl && wl.groups[0].items.length === 3 && wl.groups[0].items[0].speak.lang === 'en-GB' && fl && fl.groups[0].items.length === 3 && fl.goal === 2, 'import: say-it-like-a-local words (read aloud) and the tasting card');
  ok(px.map.sea.en === 'Test Sea' && px.map.stops.length === 2 && px.map.stops[1].x === 92 && px.map.stops[1].y === 8 && JSON.stringify(px.map.days) === '[["inn"],["square","inn"]]', 'import: the living map with clamped positions and only known stops per day');
  ok(dr.seed.info.stays[0].why.en === 'Close to everything' && dr.report.todo === 0, 'import: "why we chose it" filled, nothing left TODO');
  { const cd = px.countdown || {}, dc = px.declaration || {};
    ok(cd.own === 14 && cd.doors[0].en === 'Door 1 of the test' && cd.doors[13].en === 'Tomorrow!' && dc.counts.map((c) => c.k).join() === 'tarts,boats,birds' && dc.texts.length === 1 && dc.title.en === 'Customs Declaration' && !px.little && d0.peek.doors === 14 && d0.peek.customs === 3 && !d0.peek.little,
      `import: the passport's own countdown doors (a broken one dropped) and customs form; no child under three with a birth month → no little one's edition (${JSON.stringify({ own: cd.own, n: (cd.doors || []).length, dc: (dc.counts || []).map((c) => c.k), little: !!px.little, peek: d0.peek })})`); }
  ok(dr.seed.info.guide.length === 1 && dr.seed.info.guide[0].title.en === 'Clocks' && !JSON.stringify(dr.seed).includes('KL4PQZ') && dr.report.warns.some((w) => /removed info\.guide\[1\] \(looked like a booking reference\)/.test(w)), `import: a guide card that looks like a booking reference is taken out and named, the book is kept (${JSON.stringify(dr.report.warns)})`);
  ok(dr.seed.days[0].moving.th === 'ไทย: Walk 5 min' && dr.seed.days[0].planned[0].th === 'ไทย: Test Square' && dr.seed.days[1].planned[0].th === 'ไทย: Test Square', 'import: a blank, a space or a null Thai from the model counts as missing and is translated');
  { const db = new Client({ connectionString: u.toString() }); await db.connect(); await db.query('UPDATE ai_usage SET calls=0'); await db.end(); }   // a fresh day's allowance: saving starts the book's drawings (6 calls)
  const sv = await fetch(BASE + '/api/b/import/' + imp.drafts[0].id + '/save', { method: 'POST', headers: H, body: '{}' });
  const svj = await sv.json();
  ok(sv.status === 200 && svj.id === 'test-hop' && svj.art === 'started', 'import: saved as a book, and the page is told its drawings started');
  const stt = await state(), nt = stt.trips.find((t) => t.id === 'test-hop');
  ok(nt && nt.source === 'manual' && nt.days.length === 2 && nt.days[1].plan.plan[2].en === 'Super Fun Zone opens' && nt.days[0].planned[0].th === 'ไทย: Test Square' && nt.days[1].planned[0].th === 'ไทย: Test Square' && nt.firsts.length === 3 && nt.firsts[0].key === 'ferry' && nt.passport.days.length === 2, 'import: the new book is in the state with its days, plans, its own firsts and passport');
  { const g = nt.days.map((d) => (d.plan.plan || []).map((r, k) => (r.go === true ? k : -1)).filter((k) => k >= 0)), sent = importCalls.map((c) => c.system + c.user).join('\n');
    ok(g.every((x) => x.length === 1 && x[0] === 1) && /go = true on exactly one row a day/.test(sent), `import: the model is asked to mark the step the family leaves on (go), and a day keeps one mark — the first (${JSON.stringify(g)})`); }
  { // a book that came through the import (extract → kids' pages → extras → Thai → plan-to-seed) loses nothing on the one-page Today either
    await page.goto(BASE + '/#/t/test-hop/today/0'); await page.reload(); await page.waitForFunction(() => typeof S === 'object' && S && S.trips.some((x) => x.id === 'test-hop' && x.days[0] && x.days[0].plan), null, { timeout: 15000 });
    const lost = await page.evaluate(todayLost, ['test-hop']);
    ok(lost.length === 0, `import: Today loses nothing of the imported book's full plan (${lost.slice(0, 4).join(' | ') || 'nothing missing'}${lost.length > 4 ? ` … ${lost.length}` : ''})`); }
  ok((await (await fetch(BASE + '/api/b/import', { headers: { cookie: ck } })).json()).drafts.length === 0, 'import: the draft is gone once saved');
  ok(nt.info.ifthen && Array.isArray(nt.info.ifthen.rows) && nt.info.ifthen.rows.length === 1 && nt.info.ifthen.cols.length === 2 && nt.info.visa && nt.info.visa.groups.length === 1 && !nt.info.visa.flow, 'import: the model\'s {plans:{…}} if-then table is stored in the seeds\' shape ({cols, rows}); a visa without a step list is kept as it came');
  // ---- the book's own pictures (server/bookart.js): saving an imported book starts the drawing by itself — a circle per day, the crest, then the two guides
  { const artDirs = () => fs.readdirSync(path.join(data, 'media', 'd', 'test-hop')).filter((v) => fs.readdirSync(path.join(data, 'media', 'd', 'test-hop', v)).length).length;   // version folders that still hold files
    let art; for (let k = 0; k < 150; k++) { art = await (await fetch(BASE + '/api/b/art', { headers: { cookie: ck } })).json(); if (art.status === 'done' || art.status === 'error') break; await new Promise((r) => setTimeout(r, 200)); }
    ok(art.status === 'done' && art.trip === 'test-hop' && art.done === 5 && art.total === 5 && art.on === true && art.runs === 2, `bookart: the saved book's pictures are drawn by themselves (${JSON.stringify(art)})`);
    const kinds = artCalls.map((c) => c.kind).join(',');
    ok(kinds === 'day,day,day,crest,names,guide,guide' && artCalls.every((c) => /hand-drawn house style/.test(c.system) && /no <script>/.test(c.system)),
      `bookart: one call per day (an unsafe answer asked again), the crest, the guides' names, a guide each — in the house style (${kinds})`);
    ok(artCalls[0].user === artCalls[1].user && /"Day 1 of the test"/.test(artCalls[0].user) && /Testland/.test(artCalls[0].user) && /Super Fun Zone opens/.test(artCalls[2].user) && /viewBox="-4 -4 108 108"/.test(artCalls[2].user) && /<svg viewBox="-4 -4 108 108"/.test(artCalls[2].user)
      && /"The Test Hop"/.test(artCalls[3].user) && /TESTLAND · MARCH 2027/.test(artCalls[3].user) && /Mimi/.test(artCalls[4].user) && /"Momo": a crab from Testland/.test(artCalls[5].user) && /#FF8A5B/.test(artCalls[5].user),
      `bookart: a day asks for its title, place, headlines and the owner's example drawing; the crest its title and month; the guides their names and kinds (${[0, 2, 3, 4, 5].map((k) => artCalls[k].user.slice(0, 150)).join(' || ')})`);
    ok(!artCalls.some((c) => /KL4PQZ|999/.test(c.user)) && !artCalls.slice(0, 4).some((c) => /Mimi|Mika|มีมี่|มีก้า/.test(c.user)), 'bookart: nothing private in a prompt; the children are named only where the guides greet them');
    const st2 = (await state()).trips.find((t) => t.id === 'test-hop');
    ok(/^\/media\/art\/test-hop\/day-\{n\}\.svg\?v=/.test(st2.theme.art) && /^\/media\/art\/test-hop\/crest\.svg\?v=/.test(st2.passport.style.crest) && st2.passport.colour === '' && st2.theme.artRuns === 1
      && st2.passport.guides.length === 2 && st2.passport.guides[0].key === 'momo' && st2.passport.guides[0].name.th === 'โมโม่' && /^\/media\/art\/test-hop\/guide-1\.svg\?v=/.test(st2.passport.guides[0].art) && st2.passport.guides[1].hello.en === 'Pepper is up in the sky',
      'bookart: the book now points at its drawn circles, crest and guides (Kiki and Roo stand down); the colouring page uses the day circles');
    const day1 = await fetch(BASE + st2.theme.art.replace('{n}', '1'), { headers: { cookie: ck } }), day1Text = await day1.text();
    ok(day1.status === 200 && day1.headers.get('content-type').startsWith('image/svg+xml') && /default-src 'none'/.test(day1.headers.get('content-security-policy')) && day1Text.startsWith('<svg') && !/script/.test(day1Text) && !/Here it is/.test(day1Text), 'bookart: a day circle is served as locked-down SVG, the prose around the answer stripped, the unsafe answer never kept');
    ok((await fetch(BASE + st2.passport.style.crest, { headers: { cookie: ck } })).status === 200 && (await fetch(BASE + st2.passport.guides[1].art, { headers: { cookie: ck } })).status === 200 && (await fetch(BASE + '/media/art/test-hop/day-1.svg')).status === 401 && (await fetch(BASE + '/media/art/test-hop/day-9.svg', { headers: { cookie: ck } })).status === 404, 'bookart: crest and guides served; signed-in only; a day never drawn is 404');
    ok((await fetch(BASE + '/api/b/art/hk-macau-2026', { method: 'POST', headers: H, body: '{}' })).status === 409, 'bookart: a book with the owner\'s own drawings is never redrawn');
    ok((await fetch(BASE + st2.theme.art.replace('{n}', '1').replace(/v=\w+/, 'v=nope'), { headers: { cookie: ck } })).status === 404, 'bookart: a picture is served only under the version its url names');
    const n0 = artCalls.length, again = await fetch(BASE + '/api/b/art/test-hop', { method: 'POST', headers: H, body: '{}' });
    ok(again.status === 202, 'bookart: a redraw can be asked for (every picture drawn again)');
    for (let k = 0; k < 150; k++) { art = await (await fetch(BASE + '/api/b/art', { headers: { cookie: ck } })).json(); if (art.status !== 'running') break; await new Promise((r) => setTimeout(r, 200)); }
    const st3 = (await state()).trips.find((t) => t.id === 'test-hop');
    ok(art.status === 'error' && art.error === 'failed' && artCalls.length === n0 + 5 && st3.theme.art === st2.theme.art && st3.theme.artRuns === 1 && st3.passport.guides[0].key === 'momo'
      && (await fetch(BASE + st2.theme.art.replace('{n}', '2'), { headers: { cookie: ck } })).status === 200 && artDirs() === 1,
      `bookart: a run whose guides never come back usable fails, the book keeps every picture it had and the half-drawn version is removed (${art.status}/${art.error}, ${artCalls.length - n0} calls)`);
    { const db = new Client({ connectionString: u.toString() }); await db.connect(); await db.query('UPDATE ai_usage SET calls=0'); await db.end(); }   // two runs used 12 of the 17: a fresh allowance for the third
    const n1 = artCalls.length, third = await fetch(BASE + '/api/b/art/test-hop', { method: 'POST', headers: H, body: '{}' });
    ok(third.status === 202, 'bookart: a failed run does not use up a redraw');
    for (let k = 0; k < 150; k++) { art = await (await fetch(BASE + '/api/b/art', { headers: { cookie: ck } })).json(); if (art.status !== 'running') break; await new Promise((r) => setTimeout(r, 200)); }
    const st4 = (await state()).trips.find((t) => t.id === 'test-hop');
    ok(art.status === 'done' && artCalls.length === n1 + 6 && st4.theme.artRuns === 2 && st4.theme.art !== st2.theme.art && (await fetch(BASE + st4.theme.art.replace('{n}', '1'), { headers: { cookie: ck } })).status === 200
      && (await fetch(BASE + st2.theme.art.replace('{n}', '1'), { headers: { cookie: ck } })).status === 404 && artDirs() === 1,
      `bookart: the redraw drew everything again under a new version and the old one is gone (${artCalls.length - n1} calls)`);
    ok((await fetch(BASE + '/api/b/art/test-hop', { method: 'POST', headers: H, body: '{}' })).status === 429, 'bookart: ART_RUNS full drawings per book, then no more');
    { const db = new Client({ connectionString: u.toString() }); await db.connect(); await db.query('UPDATE ai_usage SET calls=17'); await db.end(); }
    const sv2 = await fetch(BASE + '/api/b/art/test-hop', { method: 'POST', headers: H, body: '{}' });   // runs are used up, but the allowance check comes first
    ok(sv2.status === 429 && ['runs', 'limit'].includes((await sv2.json()).error), 'bookart: a book is never started on an allowance that cannot carry it');
    { const db = new Client({ connectionString: u.toString() }); await db.connect(); await db.query('UPDATE ai_usage SET calls=0'); await db.end(); }
    const zip = Buffer.from(await (await fetch(BASE + '/api/backup.zip', { headers: { authorization: 'Bearer story-backup-token-0123456789' } })).arrayBuffer());
    const names = await new Promise((res, rej) => yauzl.fromBuffer(zip, { lazyEntries: true }, (e, z) => { if (e) return rej(e); const ns = []; z.on('entry', (en) => { ns.push(en.fileName); z.readEntry(); }); z.on('end', () => res(ns)); z.readEntry(); }));
    ok(['art/test-hop/day-1.svg', 'art/test-hop/day-2.svg', 'art/test-hop/crest.svg', 'art/test-hop/guide-1.svg', 'art/test-hop/guide-2.svg'].every((n) => names.includes(n)) && !names.some((n) => n.startsWith('art/hk-macau-2026/')), 'bookart: the drawn pictures travel in the backup (the owner\'s SVGs come with the app, not the zip)');
  }
  // ---- the stock art library fills a book's days first; the helper draws only the rest (docs/STOCK-ART.md §5.7)
  { ok((await fetch(BASE + '/api/b/sample', { method: 'POST', headers: H, body: '{}' })).status === 200, 'the Tokyo sample book is made (its days take the library\'s pictures)');
    ok((await fetch(BASE + '/api/b/art/sakura-hop-2028', { method: 'POST', headers: H, body: '{}' })).status === 409, 'bookart: a book whose every day has a library picture needs no drawing');
    { const db = new Client({ connectionString: u.toString() }); await db.connect(); await db.query("UPDATE trips SET theme = jsonb_set(theme, '{artDays,1}', '\"\"') WHERE id='sakura-hop-2028'"); await db.end(); }
    const n2 = artCalls.length, go = await fetch(BASE + '/api/b/art/sakura-hop-2028', { method: 'POST', headers: H, body: '{}' });
    let art2; for (let k = 0; k < 150; k++) { art2 = await (await fetch(BASE + '/api/b/art', { headers: { cookie: ck } })).json(); if (art2.status !== 'running') break; await new Promise((r) => setTimeout(r, 200)); }
    const kinds2 = artCalls.slice(n2).map((c) => c.kind).join(), sk = (await state()).trips.find((t) => t.id === 'sakura-hop-2028');
    ok(go.status === 202 && art2.status === 'done' && art2.total === 2 && kinds2 === 'day' && /^\/stock\//.test(sk.passport.style.crest) && sk.passport.guides.map((g) => g.key).join() === 'hana,momo' && sk.passport.guides.every((g) => /^\/stock\/jp\/guide-/.test(g.art))
      && /^\/stock\//.test(sk.theme.artDays[0]) && sk.theme.artDays[1] === '' && /^\/media\/art\/sakura-hop-2028\/day-\{n\}\.svg/.test(sk.theme.art)
      && (await fetch(BASE + sk.theme.art.replace('{n}', '2'), { headers: { cookie: ck } })).status === 200 && (await fetch(BASE + sk.theme.art.replace('{n}', '1'), { headers: { cookie: ck } })).status === 404,
      `bookart: only the day without a library picture is drawn; the library's Japan crest and its two guides (Hana, Momo) are kept (${kinds2}, ${JSON.stringify(art2)})`);
    await fetch(BASE + '/api/b/trips/sakura-hop-2028', { method: 'DELETE', headers: H });
    { const db = new Client({ connectionString: u.toString() }); await db.connect(); await db.query('UPDATE ai_usage SET calls=0'); await db.end(); }
  }
  // ---- a child's own character from a photo (#/family, OpenAI): a refused try is free, three a year, the drawing is family-only
  { const sharp = createRequire(import.meta.url)('sharp');
    const photo = await sharp({ create: { width: 2400, height: 3200, channels: 3, background: '#8B5A2B' } }).jpeg().toBuffer();
    const draw = () => fetch(BASE + '/api/b/family/avatar/mimi', { method: 'POST', headers: { 'x-mb': '1', cookie: ck, 'content-type': 'image/jpeg' }, body: photo });
    const quota = async () => (await (await fetch(BASE + '/api/b/family/avatars', { headers: { cookie: ck } })).json());
    const noBirth = await draw();
    ok(noBirth.status === 400 && (await noBirth.json()).error === 'birth' && openaiCalls.length === 0, 'avatars: no drawing before the birth month is set (the character is drawn at the child\'s age)');
    const ym = (mAgo) => { const d = new Date(); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() - mAgo); return d.toISOString().slice(0, 7); };
    const fam = await fetch(BASE + '/api/b/family', { method: 'PUT', headers: H, body: JSON.stringify({ profile: {}, children: [{ slug: 'mimi', name_th: 'มีมี่', name_en: 'Mimi', emoji: '👧', birth_ym: ym(42) }, { slug: 'mika', name_th: 'มีก้า', name_en: 'Mika', emoji: '👶', birth_ym: ym(18) }] }) });
    ok(fam.ok, 'avatars: the parents set the birth months');
    const q0 = await quota();
    ok(q0.on === true && q0.yearly === 3 && q0.left.mimi === 3 && q0.left.mika === 3, 'avatars: on with the OpenAI key, three a year for each child');
    const r0 = await draw();
    ok(r0.status === 502 && (await r0.json()).error === 'refused' && (await quota()).left.mimi === 3, 'avatars: a picture the safety system turns down says so and does not use a try');
    const c = openaiCalls[0], body = c.raw.toString('latin1');
    ok(c.headers.authorization === 'Bearer test-openai' && /multipart\/form-data/.test(c.headers['content-type']) && /name="model"\r\n\r\ngpt-image-1/.test(body) && /name="background"\r\n\r\ntransparent/.test(body) && /name="size"\r\n\r\n1024x1536/.test(body) && body.includes('Transparent background.') && body.includes('The child is 3 and a half years old: draw them at exactly that age'), 'avatars: one multipart call to the image model, transparent background, portrait, the child\'s age today');
    ok(c.raw.length < photo.length && c.raw.length < 2.5e6, 'avatars: the photo is shrunk to 1024 px before it leaves');
    const r1 = await draw(), j1 = await r1.json();
    ok(r1.ok && /^[0-9a-f]{12}$/.test(j1.avatar) && j1.left === 2, `avatars: drawn and used at once, two tries left (${JSON.stringify(j1)})`);
    const st = await (await fetch(BASE + '/api/b/state', { headers: { cookie: ck } })).json();
    ok(st.children.find((k) => k.slug === 'mimi').avatar === j1.avatar && st.features.avatar === true, 'avatars: the state carries the drawing id');
    const full = await fetch(BASE + `/media/kid/mimi/full.png?v=${j1.avatar}`, { headers: { cookie: ck } }), face = await fetch(BASE + '/media/kid/mimi/face.png', { headers: { cookie: ck } });
    const fm = await sharp(Buffer.from(await full.arrayBuffer())).metadata(), cm = await sharp(Buffer.from(await face.arrayBuffer())).metadata();
    ok(full.ok && full.headers.get('content-type') === 'image/png' && fm.hasAlpha && fm.height <= 900 && fm.width < 400 && cm.width === 256 && cm.height === 256, `avatars: a trimmed full figure with transparency and a 256 px face (${fm.width}×${fm.height})`);
    ok((await fetch(BASE + '/media/kid/mimi/full.png')).status === 401, 'avatars: never without signing in');
    const brand = await (await fetch(BASE + '/api/brand')).json();
    ok(brand.kids.find((k) => k.slug === 'mimi').a === 1 && !JSON.stringify(brand).includes(j1.avatar), 'avatars: the sign-in page only learns that a drawing exists, not where');
    const r2 = await draw(), j2 = await r2.json();
    ok(r2.ok && j2.left === 1 && j2.avatars.length === 2 && j2.avatars[0].id === j1.avatar && j2.avatars[1].id === j2.avatar && j2.avatars[1].age_m === 42 && /^\d{4}-\d{2}-\d{2}$/.test(j2.avatars[1].at), `avatars: every drawing is kept with its day and the age it was drawn at (${JSON.stringify(j2.avatars)})`);
    ok((await fetch(BASE + `/media/kid/mimi/full.png?v=${j1.avatar}`, { headers: { cookie: ck } })).ok && (await fetch(BASE + '/media/kid/mimi/full.png?v=deadbeef0000', { headers: { cookie: ck } })).ok, 'avatars: an older book still gets its own drawing; an id the child doesn\'t own falls back to the newest');
    const st2 = await (await fetch(BASE + '/api/b/state', { headers: { cookie: ck } })).json();
    ok(st2.children.find((k) => k.slug === 'mimi').avatars.length === 2 && st2.children.find((k) => k.slug === 'mimi').avatar === j2.avatar, 'avatars: the state carries the drawing history for each book to pick from');
    await draw();
    const r4 = await draw();
    ok(r4.status === 429 && (await r4.json()).left === 0 && openaiCalls.length === 4, 'avatars: the fourth try in a year is refused before any call');
    ok((await fetch(BASE + '/api/b/family/avatar/mimi', { method: 'DELETE', headers: { 'x-mb': '1', cookie: ck } })).ok && (await fetch(BASE + '/media/kid/mimi/full.png', { headers: { cookie: ck } })).status === 404 && (await fetch(BASE + `/media/kid/mimi/full.png?v=${j1.avatar}`, { headers: { cookie: ck } })).status === 404 && (await quota()).left.mimi === 0, 'avatars: back to the plain drawing — every drawing goes; the tries used stay used');
    { const kidsNow = (await state()).children.map((k) => ({ slug: k.slug, name_th: k.name_th, name_en: k.name_en, emoji: k.emoji, birth_ym: k.birth_ym }));
      const withTemp = await fetch(BASE + '/api/b/family', { method: 'PUT', headers: H, body: JSON.stringify({ profile: {}, children: [...kidsNow, { slug: 'temp', name_th: 'เทมป์', name_en: 'Temp', emoji: '🧸', birth_ym: ym(30) }] }) });
      const dr = await fetch(BASE + '/api/b/family/avatar/temp', { method: 'POST', headers: { 'x-mb': '1', cookie: ck, 'content-type': 'image/jpeg' }, body: photo });
      const dir = path.join(data, 'media', 'k', 'temp'), files = () => (fs.existsSync(dir) ? fs.readdirSync(dir) : []);
      ok(withTemp.ok && dr.ok && files().length === 2, `a third child gets a drawn character (${files().length} files)`);
      const gone = await fetch(BASE + '/api/b/family', { method: 'PUT', headers: H, body: JSON.stringify({ profile: {}, children: kidsNow }) });
      ok(gone.ok && files().length === 0 && !(await state()).children.some((k) => k.slug === 'temp'), 'removing a child removes the character drawn from their photo too (nothing of a removed child stays)'); }
    ok((await fetch(BASE + '/api/b/family/avatar/nobody', { method: 'POST', headers: { 'x-mb': '1', cookie: ck, 'content-type': 'image/jpeg' }, body: photo })).status === 404, 'avatars: only for a child of this family');
  }
  // ---- the helper drafts a book from photos (docs/SNAP-BOOK.md P3): names, a summary a day, the foreword — from text facts only
  // (the days' places and photo moments, the family's words); what the parents wrote stays; one call a step on the daily cap
  {
    const db = new Client({ connectionString: u.toString() }); await db.connect(); await db.query('UPDATE ai_usage SET calls=13'); await db.end();   // 5 left of 18
    const post = (u2, b, m = 'POST') => fetch(BASE + u2, { method: m, headers: H, body: JSON.stringify(b) });
    const sb = await (await post('/api/b/snap', { days: [{ date: '2025-12-12', place: { th: 'ปากช่อง', en: 'Pak Chong' } }, { date: '2025-12-13', title: { th: 'วันฝนตก', en: 'The rainy day' } }] })).json();
    const sharp = createRequire(import.meta.url)('sharp'), jp = await sharp({ create: { width: 64, height: 48, channels: 3, background: '#88aa66' } }).jpeg().toBuffer();
    for (const [k, at] of [[1, Date.parse('2025-12-12T09:10:00+07:00')], [2, Date.parse('2025-12-12T09:40:00+07:00')]]) await fetch(`${BASE}/api/b/media/ph-sd-000${k}?trip=${sb.id}&day=0&at=${at}&place=${encodeURIComponent('ทุ่งทานตะวัน')}`, { method: 'PUT', headers: { 'x-mb': '1', cookie: ck, 'content-type': 'image/jpeg' }, body: jp });
    await put(`/api/b/entries/${sb.id}.q.d1`, { trip: sb.id, day: 1, kind: 'quote', child: 'mimi', text: 'ฝนตกเปาะแปะ' });
    await put(`/api/b/entries/${sb.id}.sum.d1`, { trip: sb.id, day: 1, kind: 'sum', text: 'พ่อแม่เขียนเอง' });
    const before = calls.length;
    ok((await post(`/api/b/snap/${sb.id}/draft`, { stories: true })).status === 429, 'snap draft: names + 2 summaries + foreword + 2 stories (6 calls) do not fit the 5 left today — refused before any call');
    const st0 = await post(`/api/b/snap/${sb.id}/draft`, {});
    ok(st0.status === 202 && (await post(`/api/b/snap/${sb.id}/draft`, {})).status === 409, 'snap draft: started (202); a second press while it runs is busy (409)');
    let job; for (let k = 0; k < 80; k++) { job = (await (await fetch(BASE + '/api/b/snap/draft', { headers: { cookie: ck } })).json()).job; if (job && job.status !== 'running') break; await new Promise((r) => setTimeout(r, 150)); }
    const mine = calls.slice(before), names = mine.find((c) => String(c.body.system).includes('photo book of a trip'));
    const s1 = await state(), t1 = s1.trips.find((x) => x.id === sb.id), es = s1.entries.filter((e) => e.trip === sb.id);
    ok(job && job.status === 'done' && job.steps.map((s) => s.k + ':' + s.st).join() === 'names:done,sum:done,sum:kept,fore:done', `snap draft: done step by step; the parents' summary kept, no call for it (${job && job.steps.map((s) => s.k + ':' + s.st).join()})`);
    ok(t1.title.th === 'เขาใหญ่ทุ่งดอกไม้' && t1.days[0].title.en === 'Sunflowers at breakfast' && t1.days[0].emoji === '🌻' && t1.days[1].title.en === 'The rainy day', `snap draft: the book and its untouched day named; a day the parents named keeps its name (${JSON.stringify([t1.title, ...t1.days.map((d) => d.title)])})`);
    ok(es.find((e) => e.id === `${sb.id}.sum.d0`).text.includes('ฝันดี') && es.find((e) => e.id === `${sb.id}.sum.d1`).text === 'พ่อแม่เขียนเอง' && es.find((e) => e.id === `${sb.id}.fore.all`), 'snap draft: a summary for the day without one, the foreword; the parents\' summary untouched');
    ok(es.find((e) => e.id === `${sb.id}.sum.d0`).src === 'ai' && es.find((e) => e.id === `${sb.id}.fore.all`).src === 'ai' && !es.find((e) => e.id === `${sb.id}.sum.d1`).src,
      'snap draft (C3): what the helper wrote is marked as its draft; the parents\' own summary is not');
    { const e0 = es.find((e) => e.id === `${sb.id}.fore.all`), put = (body) => fetch(BASE + '/api/b/entries/' + encodeURIComponent(e0.id), { method: 'PUT', headers: H, body: JSON.stringify({ trip: sb.id, day: null, kind: 'fore', ...body }) });
      await put({ text: e0.text }); const same = (await state()).entries.find((e) => e.id === e0.id).src;
      await put({ text: e0.text, accept: true }); const kept = (await state()).entries.find((e) => e.id === e0.id).src;
      ok(same === 'ai' && !kept, `snap draft (C3): saving the same words keeps the mark, "keep this draft" clears it (${same} → ${kept})`);
      const db3 = new Client({ connectionString: u.toString() }); await db3.connect(); await db3.query("UPDATE entries SET src='ai' WHERE id=$1", [e0.id]); await db3.end(); }
    const sent = mine.map((c) => (typeof c.body.messages[0].content === 'string' ? c.body.messages[0].content : '')).join('\n');
    ok(mine.length === 3 && names && names.body.max_tokens === 2000 && !names.body.system.includes('ห้ามใช้สำนวนแบบ AI') && sent.includes('ที่ไหน: ปากช่อง') && sent.includes('ช่วงเช้า · ทุ่งทานตะวัน (2)') && sent.includes('ฝนตกเปาะแปะ')
      && !/"image"|base64|\d+\.\d{3,}/.test(JSON.stringify(mine.map((c) => c.body.messages))), `snap draft: 3 calls, text facts only — the day's place, the photo moments (part of day · place · how many), the kids' words; no photo, no position (${mine.length})`);
    // the page (C1 → C2): what to draft, how many calls, the steps as they go, then the book
    { const db2 = new Client({ connectionString: u.toString() }); await db2.connect(); await db2.query('UPDATE ai_usage SET calls=0'); await db2.end(); }
    const pc = await browser.newContext({ viewport: { width: 390, height: 844 } }), pp = await pc.newPage();
    await pp.goto(BASE + '/'); await pp.waitForSelector('#lf'); await pp.fill('#lname', 'Mum'); await pp.fill('#lcode', CODE); await pp.keyboard.press('Enter'); await pp.waitForSelector('.shelf');
    await pp.goto(`${BASE}/#/t/${sb.id}`); await pp.waitForSelector('.hubrow.snapdraftgo');
    await pp.click('.hubrow.snapdraftgo'); await pp.waitForSelector('.snapopts');
    const calls0 = await pp.textContent('.snapfoot small');
    await pp.check('[data-snapopt="stories"]'); const calls1 = await pp.textContent('.snapfoot small');
    ok(/4 helper calls/.test(calls0) && /6 helper calls/.test(calls1) && /no photos, no positions/.test(await pp.textContent('.snapnote')) && await pp.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
      `snap draft page: the parts to draft and what they cost, counted in place (${calls0} → ${calls1}); what the helper gets said up front`);
    await pp.uncheck('[data-snapopt="stories"]'); await pp.uncheck('[data-snapopt="fore"]'); await pp.uncheck('[data-snapopt="sums"]');
    await pp.click('[data-a="snapdraft"]');
    await pp.waitForFunction(() => /The draft is ready/.test(document.querySelector('main h1').textContent), null, { timeout: 15000 });
    ok(await pp.locator('.snapsteps li').count() === 1 && await pp.locator('.snapsteps li.ok').count() === 1 && await pp.locator(`.snapfoot a[href="#/t/${sb.id}/book"]`).count() === 1, 'snap draft page: the steps as they go, then "read the book"');
    // C3: one page to check the draft — the helper's texts carry their mark, "keep every draft" keeps them, a changed day name saves when left
    await pp.click(`.snapfoot a[href="#/t/${sb.id}/draft/review"]`); await pp.waitForSelector('.rvday');
    const tags0 = await pp.locator('.aitag').count(), boxes = await pp.locator('.rvday textarea, .rvbook textarea').count();
    // the book itself carries a quiet tag on a draft not yet kept (the parents only, never printed), leading back to this page
    await pp.goto(`${BASE}/#/t/${sb.id}/book`); await pp.waitForSelector('.daysum');
    const bookTags = await pp.locator(`a.aitag2[href="#/t/${sb.id}/draft/review"]`).count();
    await pp.goto(`${BASE}/#/t/${sb.id}/draft/review`); await pp.waitForSelector('.rvday');
    await pp.locator('.rvday').nth(1).locator('summary').click(); await pp.fill('#rvd1', 'Rain and puddles'); await pp.press('#rvd1', 'Tab');
    await pp.click('[data-a="snapkeepall"]'); await pp.waitForFunction(() => !document.querySelector('.aitag'), null, { timeout: 8000 });
    await pp.waitForFunction(() => queue.length === 0, null, { timeout: 8000 });
    const s3 = await state(), left = s3.entries.filter((e) => e.trip === sb.id && e.src === 'ai').length, t3 = s3.trips.find((x) => x.id === sb.id);
    ok(tags0 === 2 && boxes === 5 && left === 0 && t3.days[1].title.en === 'Rain and puddles' && await pp.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
      `snap draft review (C3): the foreword and a summary marked as drafts, "keep every draft" keeps them, a day's name saves when left (${tags0} marked, ${boxes} boxes, ${left} left, ${t3.days[1].title.en})`);
    ok(bookTags === 2, `snap draft: the book shows "drafted by the helper · check" on the foreword and the summary not yet kept (${bookTags})`);
    // the helper looks at the photos first, when the parents tick it (PHOTO_AI=1 here): a day with photos is seen, a day without is skipped
    { const db4 = new Client({ connectionString: u.toString() }); await db4.connect(); await db4.query('UPDATE ai_usage SET calls=0'); await db4.end(); }
    const nCalls = calls.length;
    ok((await post(`/api/b/snap/${sb.id}/draft`, { photos: true, names: false, sums: false, fore: false })).status === 202, 'snap draft with photos: started');
    let jp2; for (let k = 0; k < 80; k++) { jp2 = (await (await fetch(BASE + '/api/b/snap/draft', { headers: { cookie: ck } })).json()).job; if (jp2 && jp2.status !== 'running') break; await new Promise((r) => setTimeout(r, 150)); }
    const seenNow = (await state()).media.filter((m) => m.trip === sb.id && m.day === 0 && m.ai).length, pcalls = calls.slice(nCalls);
    ok(jp2 && jp2.status === 'done' && jp2.steps.map((s) => s.k + ':' + s.st).join() === 'photos:done,photos:skip' && seenNow === 2 && pcalls.length === 1 && JSON.stringify(pcalls[0].body).includes('"image"'),
      `snap draft with photos: the day with photos is looked at (one call, its two thumbnails), the day without is skipped (${jp2 && jp2.steps.map((s) => s.k + ':' + s.st).join()} · ${seenNow} seen · ${pcalls.length} call)`);
    await pc.close();
    await fetch(BASE + `/api/b/trips/${sb.id}`, { method: 'DELETE', headers: H });
  }
  // ---- plan with the helper (docs/AI-PLANNER.md): the answers → the route (one call) → the whole book from a brief, through the import's job
  {
  { const db = new Client({ connectionString: u.toString() }); await db.connect(); await db.query('UPDATE ai_usage SET calls=0'); await db.end(); }
  const PH = { ...H, cookie: ck }, pl = (p, body, h = PH) => fetch(BASE + p, { method: 'POST', headers: h, body: JSON.stringify(body) });
  const answers = { dest: 'Tokyo with the kids', from: '2027-04-01', to: '2027-04-03', adults: 2, pace: 'slow', move: 'transit', budget: 'mid', want: 'Ueno Zoo', flights: 'PNR QZ8PLN booked', seniors: 1, junk: 'x' };
  const g0 = await (await fetch(BASE + '/api/b/planner', { headers: { cookie: ck } })).json();
  ok(g0.on === true && g0.left === 1 && g0.max === 1, `planner: on, with this month's allowance (${JSON.stringify(g0)})`);
  ok((await pl('/api/b/planner/route', { answers }, { ...PH, cookie: vck.split(';')[0] })).status === 403, 'planner: relatives cannot plan');
  ok((await pl('/api/b/planner/route', { answers: { ...answers, dest: '' } })).status === 400, 'planner: no destination → 400');
  // what our family likes (#/taste, docs/PLACES-ECOSYSTEM.md F3): kept in the profile, cleaned (a style both loved and skipped is loved), sent as words
  { const tp = await fetch(BASE + '/api/b/family/profile', { method: 'PATCH', headers: PH, body: JSON.stringify({ taste: { out: { like: ['animals', 'nope'] }, food: { like: ['noodle'], avoid: ['seafood', 'noodle'] }, needs: ['pram'], kids: { mimi: ['aquarium'] } } }) }), tj = await tp.json();
    ok(tp.status === 200 && tj.family.taste.out.like.join() === 'animals' && tj.family.taste.food.avoid.join() === 'seafood' && tj.family.taste.kids.mimi.join() === 'aquarium' && (await state()).family.taste.needs.join() === 'pram',
      `taste: the family's styles are kept in the profile and cleaned (${JSON.stringify(tj.family && tj.family.taste)})`);
    ok((await fetch(BASE + '/api/b/family/profile', { method: 'PATCH', headers: { ...PH, cookie: vck.split(';')[0] }, body: JSON.stringify({ taste: {} }) })).status === 403, 'taste: relatives cannot change it'); }
  // the things-to-do library: a heart on a sight keeps it, and the planner sends the wish list with the route ask
  { const tk = await (await fetch(BASE + '/api/b/sights?town=tokyo', { headers: { cookie: ck } })).json(), s0 = (tk.sights || []).find((x) => x.fit > -9) || {};   // a sight that suits the youngest: the planner's menu leaves out one that does not, wished or not (the first row changes as the library grows — 21 Nov 2026, the Edo-Tokyo Museum)
    const wsh = await fetch(BASE + `/api/b/sights/${s0.id}/wish`, { method: 'PUT', headers: PH, body: JSON.stringify({ on: true }) });
    ok(wsh.status === 200 && tk.sights.length >= 15, `sights: a heart keeps a sight on the family's wish list (${tk.sights.length} in Tokyo)`);
    globalThis.__wishName = s0.name && s0.name.en;
    // E5: what we did and thought there comes back on the library — a 5-star review of one sight, a check-in at another
    const okk = tk.sights.filter((x) => x.fit !== -9 && x.id !== s0.id), s1 = okk.find((x) => /museum/i.test(x.name.en)) || okk[0], s2 = okk.find((x) => x !== s1);   // the loved one is a museum: E6 below learns the "Kids' museums" style from its name   // a sight 'not for' the youngest never reaches the planner's menu
    await put('/api/b/reviews/' + `${T}.rev.place.e5-loved`, { trip: T, day: 1, kind: 'place', key: 'e5-loved', name: s1.name, rating: 5, again: true });
    await put('/api/b/places', { trip: T, key: 'e5-been', day: 1, kind: 'place', name: s2.name });
    const tk2 = await (await fetch(BASE + '/api/b/sights?town=tokyo', { headers: { cookie: ck } })).json(), f1 = (tk2.sights.find((x) => x.id === s1.id) || {}).fam, f2 = (tk2.sights.find((x) => x.id === s2.id) || {}).fam;
    ok(f1 && f1.r === 5 && f1.again === true && f2 && f2.been === 1 && !tk2.sights.find((x) => x.id === s0.id).fam,
      `sights (E5): a review and a check-in come back as our own verdict on the library's card (${JSON.stringify(f1)} · ${JSON.stringify(f2)})`);
    globalThis.__lovedName = s1.name.en; }
  const c0 = calls.length, rr = await pl('/api/b/planner/route', { answers }), rj = await rr.json(), rt = rj.route || {};
  ok(rr.status === 200 && rt.days && rt.days.length === 3 && rt.days.map((d) => d.date).join() === '2027-04-01,2027-04-02,2027-04-03' && rt.countries.join() === 'jp' && rt.title.en === 'Sakura test hop',
    `planner: the route comes back cleaned — the family's dates laid out again, a bad country code dropped (${rr.status} ${JSON.stringify(rj).slice(0, 300)})`);
  const routeCall = calls[c0], rsent = JSON.stringify(routeCall && routeCall.body);
  { const P = createRequire(import.meta.url)('../server/planner.js');
    ok(routeCall && routeCall.body.max_tokens === P.routeTokens(answers) && P.routeTokens({ from: '2027-04-01', to: '2027-04-10' }, null, true) >= 2 * 10 * 1000 && P.routeTokens({ len: 31 }, null, true) <= 48000,
      `planner: the route ask has room for its days (two routes twice) — a flat 8,000 cut a 10-day pair off on the live site (${routeCall && routeCall.body.max_tokens})`); }
  { // B2: a book that is over, with yen spent on food and on shopping → the next Tokyo route's food line comes from what we really spent
    const pt = await (await pl('/api/b/trips', { slug: 'tokyo-past-test', title: { th: 'โตเกียวครั้งก่อน', en: 'Tokyo last time' }, date_from: '2025-03-01', date_to: '2025-03-03', timezone: 'Asia/Tokyo' })).json();
    const tid = pt.id || (pt.trip && pt.trip.id);
    for (const [id, amount, cat] of [['sp-past-1', 18000, 'food'], ['sp-past-2', 12000, 'food'], ['sp-past-3', 90000, 'shop']])
      await fetch(BASE + '/api/b/spend/' + id, { method: 'PUT', headers: PH, body: JSON.stringify({ trip: tid, day: 0, amount, cur: 'JPY', cat, note: '' }) });
    const er = await (await pl('/api/b/planner/route', { answers, route: rt })).json(), bg = er.route && er.route.budget || {};
    const food = (bg.lines || []).find((l) => l.k === 'food') || {};
    ok(tid && food.cur === 'JPY' && food.src === 'past' && food.past === 30000 && bg.unknown.food === 0 && !(bg.lines || []).some((l) => l.k === 'shop') && bg.past && bg.past.trips.some((x) => x.title.en === 'Tokyo last time'),   // named among the past trips, not as the first: the server is on the real clock, and a shipped book that has ended by now (Hong Kong, from 10 December 2026) is newer
      `planner (budget B2): what we really spent on a book that is over leans the next route's budget — food from our own yen, shopping never counts (${tid} · ${JSON.stringify(bg).slice(0, 400)})`); }
  { const bg = rt.budget || {}, line = (k) => (bg.lines || []).find((l) => l.k === k) || {};
    // the tickets are counted from the library's own price text: a stop with a printed number is priced (from the library, in JPY),
    // a stop without one ("Check the price") is counted as unknown — exactly as many as there are, never a guessed price
    const libIds = [...new Set(rt.days.flatMap((d) => d.stops).filter((s) => s.lib).map((s) => s.lib))];
    const sk = await (await fetch(BASE + '/api/b/sights?town=tokyo', { headers: { cookie: ck } })).json();
    const priceText = Object.fromEntries(sk.sights.map((x) => [x.id, (x.price && x.price.en) || ''])), priced = libIds.filter((id) => /\d/.test(priceText[id] || ''));
    const ticketsOk = (priced.length ? line('tickets').src === 'lib' && line('tickets').cur === 'JPY' : !line('tickets').k) && (bg.unknown || {}).tickets === libIds.length - priced.length;
    ok(rt.money && rt.money.cur === 'JPY' && rt.money.stay.join() === '18000,30000' && rt.money.move.join() === '20000,20000' && !rt.money.junk
      && line('stay').cur === 'JPY' && line('stay').lo === 36000 && line('stay').hi === 60000 && line('stay').src === 'helper' && line('move').lo === 20000
      && !line('flights').k && ticketsOk && (bg.totals || []).some((x) => x.cur === 'JPY') && /money.{0,8}cur.{0,8}ISO code/.test(JSON.stringify(calls[c0].body)),
      `planner (budget B1): the route ask asks for the helper's three numbers; the answer carries a budget — two nights' stay, getting around, tickets from the library's prices (${priced.length} priced, ${libIds.length - priced.length} unpriced counted unknown), no flights when the family typed theirs (${JSON.stringify(bg)})`); }
  ok(calls.length === c0 + 1 && /Where: Tokyo with the kids/.test(rsent) && /Ueno Zoo/.test(rsent) && !/junk/.test(rsent), 'planner: one call for the route, carrying the answers (unknown fields dropped)');
  ok(/learned on past trips/.test(rsent) && /ยัดลก/.test(rsent) && !/\.jpg|media\//.test(rsent), 'planner: the family\'s lessons from past books go with the route (words only, never a photo)');
  ok(rsent.includes('Places we would love to go to') && rsent.includes(globalThis.__wishName), `planner: the wish list goes with the route (${globalThis.__wishName})`);
  ok(/The styles our family chose/.test(rsent) && /Food we avoid: Seafood/.test(rsent) && /Child 1 especially loves: Aquariums/.test(rsent) && !/Mimi|มีมี่/.test(rsent), 'planner: the family\'s chosen styles go with the route as words, a child as "child 1", never a name');
  { const s1 = rt.days[0].stops[1] || {}, lines = (rsent.match(/\\ns\d+ /g) || []).length;
    ok(/family's library of things to do/.test(rsent) && /\\ns1 /.test(rsent) && lines >= 15 && lines <= 25 && /^[0-9a-f]{20}$/.test(s1.lib || '') && s1.en !== 'As the helper wrote it' && !s1.k && rt.days[0].stops[2].new === true && !rt.days[0].stops[0].lib && rt.lib.lib === 3 && rt.lib.fresh === 1,
      `planner (E4): the route ask carries the library's menu for Tokyo (${lines} sights by key), a stop taken from it comes back with the library's id and name, one outside it is marked new (${JSON.stringify(rt.days[0].stops)} · ${JSON.stringify(rt.lib)})`);
    const ed = await (await pl('/api/b/planner/route', { answers, route: rt })).json();
    ok(ed.route.days[0].stops[1].lib === s1.lib && ed.route.days[0].stops[2].new === true, 'planner (E4): the library id and the new mark survive an edit by hand'); }
  ok(new RegExp(`\\\\ns\\d+ ♥ ${globalThis.__wishName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`).test(rsent) && new RegExp(`\\\\ns\\d+ ★ ${globalThis.__lovedName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`).test(rsent) && /went before and loved it/.test(rsent),
    `planner (E5): the menu marks the wish (♥) and the place the family loved before (★), and says what the marks mean (${(rsent.match(/s\d+ [♥★✓][^(]{0,60}/g) || []).join(' | ')} · ${globalThis.__wishName} · ${globalThis.__lovedName})`);
  ok(/What our own reviews suggest \(a gentle hint, not our choice\): we rated these well — outings [^"]*Kids/.test(rsent) && !/we rated these well[^"]*Animals/.test(rsent),
    `planner (E6): what the family's own reviews taught goes with the route as a gentle hint, apart from the styles the parents chose (${(rsent.match(/What our own reviews suggest[^"]{0,120}/) || ['none'])[0]})`);
  { const c2 = calls.length, tr = await pl('/api/b/planner/route', { answers, two: true }), tj = await tr.json();
    ok(tr.status === 200 && calls.length === c2 + 1 && Array.isArray(tj.routes) && tj.routes.length === 1 && tj.routes[0].label.en === 'One base' && tj.routes[0].why.th === 'ไม่ต้องย้ายกระเป๋า' && tj.routes[0].days.length === 3,
      `planner: two routes to compare in one call — a route that does not read is left out, each keeps its name and who it suits (${tr.status} ${JSON.stringify(tj).slice(0, 160)})`); }
  const edited = { ...rt, days: rt.days.slice(0, 2) };
  const cE = calls.length, er = await (await pl('/api/b/planner/route', { answers, route: edited })).json();
  ok(calls.length === cE && er.route.days.length === 2 && er.route.to === '2027-04-02', 'planner: a route edited by hand is only cleaned — no call');
  // second round: the route says more (why, the season, a rough spend, what to book ahead, each day's best bit) and carries the app's own facts
  ok(rt.why && rt.season && rt.cost && rt.ahead.length === 1 && rt.days[0].kid.en === 'Ducks on the pond' && rt.days[0].move && !rt.days[0].junk && rt.facts && rt.facts.countries.join() === 'jp' && rt.facts.emergency.some((e) => e.tel === '119') && rt.facts.visa.length === 1,
    `planner: the route says why, the season, a rough spend, what to book ahead and each day's best bit — and the visa, emergency and power lines come with it from the app's table (${JSON.stringify(rt.facts && rt.facts.visa)})`);
  { const c3 = calls.length, lk = await pl('/api/b/planner/route', { answers: { ...answers, likes: ['sea', 'bogus', 'train'], needs: ['pram'], dest: 'Okinawa', from: '', to: '', approx: 'April', len: 5 } }), sent3 = JSON.stringify(calls[c3] && calls[c3].body);
    ok(lk.status === 200 && /We like: beach and sea, trains and vehicles/.test(sent3) && /We need: we bring a pram/.test(sent3) && /When: April — 5 days/.test(sent3) && !/bogus/.test(sent3), 'planner: what the family likes and needs (chips) and the length without dates reach the helper as words; an unknown chip is dropped'); }
  // "where shall we go?": one call, no destination needed, ages only
  { const c4 = calls.length, ir = await pl('/api/b/planner/ideas', { answers: { ...answers, dest: 'ignored' } }), ij = await ir.json(), sent4 = JSON.stringify(calls[c4] && calls[c4].body);
    ok(ir.status === 200 && ij.ideas.length === 2 && ij.ideas[0].place.en === 'Da Nang' && ij.ideas[0].cc === 'vn' && ij.ideas[0].days === 4 && ij.ideas[1].days === 21 && !ij.ideas[1].cc && calls.length === c4 + 1,
      `planner ideas: a few places that fit, cleaned (a bad country code dropped, the days bounded, an empty one left out) (${ir.status} ${JSON.stringify(ij).slice(0, 200)})`);
    ok(/suggest/.test(sent4) && !/ignored/.test(sent4) && !/QZ8PLN/.test(sent4) && !/Mimi|Mika|มีมี่|มีก้า/.test(sent4), 'planner ideas: no child\'s name and no booking number in the call');
    ok((await pl('/api/b/planner/ideas', { answers }, { ...PH, cookie: vck.split(';')[0] })).status === 403, 'planner ideas: relatives cannot'); }
  // plans kept for both parents' phones: cleaned, a booking number not kept, newest first, deleted on request
  { const pput = (id, body, h = PH) => fetch(BASE + '/api/b/planner/plans/' + id, { method: 'PUT', headers: h, body: JSON.stringify(body) }), plist = async () => (await (await fetch(BASE + '/api/b/planner/plans', { headers: { cookie: ck } })).json()).plans;
    const { facts: _f, ...bare } = rt;
    ok((await pput('pltest0001', { answers, route: bare })).status === 200 && (await pput('pltest0002', { answers: { ...answers, dest: 'Osaka' }, route: bare })).status === 200, 'kept plans: saved');
    ok((await pput('BAD ID', { answers, route: bare })).status === 400 && (await pput('pltest0003', { answers, route: { days: [] } })).status === 400, 'kept plans: a bad id or a route that does not read → 400');
    ok((await pput('pltest0009', { answers, route: bare }, { ...PH, cookie: vck.split(';')[0] })).status === 403 && (await fetch(BASE + '/api/b/planner/plans', { headers: { cookie: vck.split(';')[0] } })).status === 403, 'kept plans: relatives can neither read nor write them');
    let l = await plist();
    ok(l.length === 2 && l[0].id === 'pltest0002' && l[0].answers.dest === 'Osaka' && l[1].by === 'แม่' && !/QZ8PLN/.test(JSON.stringify(l)) && !l[0].answers.junk && l[0].route.facts && l[0].route.days.length === 3,
      `kept plans: newest first, who kept it, the answers cleaned (a booking number is not kept), the app's facts added on the way out (${l.map((p) => p.id).join()})`);
    await pput('pltest0001', { answers: { ...answers, dest: 'Kyoto' }, route: bare }); l = await plist();
    ok(l.length === 2 && l[0].id === 'pltest0001' && l[0].answers.dest === 'Kyoto', 'kept plans: saving again replaces the plan and brings it to the top');
    for (let i = 0; i < 9; i++) await pput('plfill000' + i, { answers, route: bare });
    ok((await plist()).length === 8, 'kept plans: at most eight are kept');
    for (const p of (await plist()).slice(1)) await fetch(BASE + '/api/b/planner/plans/' + p.id, { method: 'DELETE', headers: PH });
    ok((await plist()).map((p) => p.id).join() === 'plfill0008', 'kept plans: deleted on request');
    await fetch(BASE + '/api/b/planner/plans/plfill0008', { method: 'DELETE', headers: PH }); }
  // ---- the family's library of places to eat: every book's places under their towns; the helper fills a town with a web check
  { const eg = async (qs = '', h = { cookie: ck }) => { const r0 = await fetch(BASE + '/api/b/eatlib' + qs, { headers: h }); return { status: r0.status, j: r0.status === 200 ? await r0.json() : {} }; };
    const l0 = (await eg()).j, tw = Object.fromEntries((l0.towns || []).map((t) => [t.town, t.n]));
    ok(l0.total > 400 && tw.Macau > 100 && tw['Hong Kong'] > 10 && tw.Sydney > 50 && l0.towns.find((t) => t.town === 'Sydney').town_th === 'ซิดนีย์' && l0.on === true,
      `eat library: the two books' places are in it under their towns (${l0.total} places · Macau ${tw.Macau} · Hong Kong ${tw['Hong Kong']} · Sydney ${tw.Sydney})`);
    ok((await eg('', { cookie: vck.split(';')[0] })).status === 403, 'eat library: relatives cannot read it');
    const f0 = (await eg('?for=' + encodeURIComponent(JSON.stringify([['Sydney', 'ซิดนีย์'], ['Tokyo', 'โตเกียว'], ['Macau', '']])))).j.for || [];
    ok(f0.length === 3 && f0[0].places.length > 50 && f0[1].places.length === 0 && f0[2].places.some((x) => x.name === 'Spotlight' && x.what && x.pr && x.q && x.src === 'book' && x.trip === 'hk-macau-2026' && !x.pick),
      `eat library: a route's towns get their places in the book's own shape, never a day's pick (${f0.map((t) => t.places.length).join(' · ')})`);
    ok((await pl('/api/b/eatlib/fill', { town: ' ' })).status === 400 && (await pl('/api/b/eatlib/fill', { town: 'Tokyo' }, { ...PH, cookie: vck.split(';')[0] })).status === 403, 'eat library: no town → 400; relatives cannot ask');
    const cF = calls.length, fr = await pl('/api/b/eatlib/fill', { town: 'Tokyo', town_th: 'โตเกียว', where: 'Japan' }), fj = await fr.json(), fsent = JSON.stringify(calls[cF] && calls[cF].body);
    ok(fr.status === 200 && fj.added === 2 && fj.tkey === 'tokyo' && calls.length === cF + 1 && /Town: Tokyo \(Japan\)/.test(fsent) && /web_search/.test(fsent) && !/Mimi|Mika|มีมี่|มีก้า|Ueno Zoo|QZ8PLN/.test(fsent),
      `eat library: the helper fills a town in one call with web search — only the town's name goes (${fr.status} ${JSON.stringify(fj)})`);
    const tk = ((await eg('?town=tokyo')).j.places || []), today = new Date().toISOString().slice(0, 10);
    ok(tk.length === 2 && tk[0].name === 'Ichiran Test' && tk[0].src === 'helper' && tk[0].st === 'open' && tk[0].checked === today && tk[0].url === 'https://example.com/i' && tk[0].what.th === 'ราเมน' && tk[1].kind === 0 && tk[1].st === 'unsure' && tk[1].url === '' && tk[1].q === 'Zoo Court, Tokyo',
      `eat library: the answer is cleaned and kept with the day it was checked — a repeat and a nameless one dropped, a bad kind, state and link put right (${tk.map((x) => x.name).join(', ')})`);
    const cG = calls.length; await pl('/api/b/eatlib/fill', { town: 'tokyo' });
    ok(/do not repeat\): Ichiran Test, Zoo Court/.test(JSON.stringify(calls[cG].body)) && (await eg('?town=tokyo')).j.places.length === 2, 'eat library: asking again names what is already there, and a place is never kept twice');
    ok((await fetch(BASE + '/api/b/eatlib/' + tk[1].id, { method: 'DELETE', headers: PH })).status === 200 && (await eg('?town=tokyo')).j.places.length === 1, 'eat library: a place taken out is gone');
    await pl('/api/b/eatlib/fill', { town: 'Tokyo' });
    ok((await eg('?town=tokyo')).j.places.length === 1, 'eat library: a place the parents took out stays out, even when the helper names it again'); }
  const c1 = calls.length, dr0 = await pl('/api/b/planner/draft', { answers, route: rt }), dj = await dr0.json();
  ok(dr0.status === 202 && dj.slug === 'sakura-test-hop-2027', `planner: the book starts as an import job (${dr0.status} ${JSON.stringify(dj)})`);
  let pj; for (let i = 0; i < 160; i++) { pj = await (await fetch(BASE + '/api/b/import', { headers: { cookie: ck } })).json(); if (pj.job.status !== 'running') break; await new Promise((r) => setTimeout(r, 250)); }
  ok(pj.job.status === 'done' && pj.drafts.some((d) => d.slug === dj.slug), `planner: the job writes a draft the import page lists (${pj.job.status}: ${(pj.job.log || []).at(-1)})`);
  const psent = JSON.stringify(calls.slice(c0).map((c) => c.body));
  { const m = /.{60}(?:Mimi|Mika|มีมี่|มีก้า).{60}/.exec(psent);
    ok(!m && /never name them/.test(psent), `planner: no child's name in any call — only their ages ("the children") (${m ? m[0] : 'none'})`); }
  ok(!/QZ8PLN/.test(psent), 'planner: a booking number typed in the answers never reaches the helper');
  { const topCall = importCalls.filter((c) => c.step === 'top').pop() || {}, topSent = `${topCall.system || ''} ${topCall.user || ''}`;
    ok(/stops taken from the family's library/.test(topSent) && /price: /.test(topSent) && (pj.job.log || []).some((l) => /stops: from the library 1 · new 1/.test(l)),
      `planner (E4): the book's brief carries the checked facts of the stops from the library, and the job log counts them (${(pj.job.log || []).filter((l) => /stops:/.test(l)).join(' | ') || 'no line'})`); }
  const steps = importCalls.slice(-8).map((c) => c.step).join();
  ok(/top,info,restsug,kids,extras,passport,thai/.test(steps) && !/restlist|restareas/.test(steps), `planner: structure, guide, places to eat suggested, kids, extras, Thai — no manual's restaurant list (${steps})`);
  const pd = pj.drafts.find((d) => d.slug === dj.slug), pdr = await (await fetch(BASE + '/api/b/import/' + pd.id, { headers: { cookie: ck } })).json(), ps = pdr.seed;
  ok(ps.info.emergency.map((e) => e.tel).join() === '110,119' && /15 days/.test(ps.info.visa.lede.en) && ps.info.guide[0].title.en === 'Power, money, roads',
    `planner: emergency numbers, the visa line and the power/money card come from the checked table, never the helper (${JSON.stringify(ps.info.emergency)})`);
  { const g0 = ps.info.restaurants.groups[0], it0 = g0.items[0], topCall = importCalls.filter((c) => c.step === 'top').pop() || {}, topSent = `${topCall.system || ''} ${topCall.user || ''}`;
    ok(g0.area.en === 'Tokyo' && g0.area.th === 'โตเกียว' && it0.name === 'Ichiran Test' && it0.what.th === 'ราเมน' && it0.q === 'Ichiran Test, Ueno, Tokyo' && !it0.src && !it0.id && g0.items.length === 1 && /family's library[^]*Tokyo: Ichiran Test \(Ramen\)/.test(topSent),
      `planner: the library's places for the route's towns lead the book's "where to eat" and are named in the brief for the days' meals (${g0.area.en}/${g0.area.th}: ${g0.items.map((x) => x.name).join(', ')} · ${JSON.stringify(it0).slice(0, 200)} · brief ${/family's library/.test(topSent)})`); }
  ok(ps.info.restaurants && ps.info.restaurants.groups[1].items[0].name === 'Test Ramen' && ps.theme.planner && ps.theme.planner.answers.dest === 'Tokyo with the kids' && pdr.report.planner === true,
    'planner: the suggested places to eat, and the answers kept with the book for later changes');
  ok(!JSON.stringify(ps.theme.planner).match(/Mimi|Mika/), 'planner: the kept answers name no child');
  { const lt = ps.passport.little, pd2 = pj.drafts.find((d) => d.slug === dj.slug);
    ok(lt && lt.kids.join() === 'mika' && lt.days.length === ps.days.length && lt.days[0].length === 3 && lt.cert.en && lt.words && pd2.peek.little === ps.days.length && pd2.peek.littleKids.join() === 'mika',
      `planner: a child under three gets the little one's edition — three things a day, for that child only (${JSON.stringify({ kids: lt && lt.kids, n: lt && lt.days.length, peek: pd2 && pd2.peek })})`); }
  { const bl = (ps.theme.budget && ps.theme.budget.lines) || [];
    ok(bl.some((l) => l.k === 'stay' && l.cur === 'JPY' && l.lo > 0) && bl.every((l) => Object.keys(l).sort().join() === 'cur,hi,k,lo'),
      `budget (B3): the rough budget travels with the book the planner wrote (${JSON.stringify(bl)})`); }
  { const db = new Client({ connectionString: u.toString() }); await db.connect(); await db.query('UPDATE ai_usage SET calls=0'); await db.end(); }
  const mo = await pl('/api/b/planner/draft', { answers, route: rt });
  ok(mo.status === 429 && (await mo.json()).error === 'month', 'planner: past this month\'s allowance → 429 month');
  const g1 = await (await fetch(BASE + '/api/b/planner', { headers: { cookie: ck } })).json();
  ok(g1.left === 0 && g1.busy === false, `planner: the allowance counts the book (${JSON.stringify(g1)})`);
  // the page: the questions, the route to read and change, then "write the book" waits for next month
  { const pc = await browser.newContext({ viewport: { width: 390, height: 844 } }), pp = await pc.newPage();
    await pp.goto(BASE + '/'); await pp.waitForSelector('#lf'); await pp.fill('#lname', 'Mum'); await pp.fill('#lcode', CODE); await pp.keyboard.press('Enter'); await pp.waitForSelector('.shelf');
    ok(await pp.locator('.plango').count() === 1, 'planner page: the shelf offers "plan with the helper"');
    await pp.goto(BASE + '/#/planner'); await pp.waitForSelector('#pldest');
    { const qd = await pp.locator('.plqs .plqd').count(), nx = await pp.locator('.plnav .plnext').count(); ok(qd === 5 && nx === 1, `planner page: the questions come a page each — five dots and a big "next" (${qd} · ${nx})`); }
    await pp.fill('#pldest', 'Tokyo'); await pp.click('.plnav .plnext'); await pp.waitForSelector('#plfrom');
    // the extras page asks nothing that must be known (owner, Nov 2026: "คนไปเที่ยวอาจจะไม่รู้ … ต้องให้ AI แนะนำหรือขึ้นให้เลือก"): a line says
    // every box may stay empty, the library's things to do of Tokyo come as taps, the flight times are a group (one arrival at a time)
    { await pp.goto(BASE + '/#/planner/more'); await pp.waitForSelector('#plwant');
      const note = await pp.locator('.plskipok').count();
      await pp.waitForFunction(() => document.querySelectorAll('#plwantsug .plchip').length > 0, null, { timeout: 6000 }).catch(() => {});
      const sights = await pp.locator('#plwantsug .plchip').count();
      if (sights) await pp.click('#plwantsug .plchip >> nth=0');
      const pick = sights ? await pp.getAttribute('#plwantsug .plchip >> nth=0', 'data-p') : '';
      await pp.click('[data-a="plantx"][data-k="flights"][data-g="arr"] >> nth=0'); await pp.click('[data-a="plantx"][data-k="flights"][data-g="arr"] >> nth=2');
      await pp.click('[data-a="plantx"][data-k="avoid"] >> nth=0'); await pp.click('[data-a="plantx"][data-k="avoid"] >> nth=0');
      const fl = await pp.inputValue('#plflights'), av = await pp.inputValue('#plavoid'), want = await pp.inputValue('#plwant');
      const pressed = await pp.locator('[data-k="flights"][aria-pressed="true"]').count();
      ok(note === 1 && sights >= 3 && want === pick && /evening|ค่ำ/.test(fl) && !/morning|เช้า/.test(fl) && pressed === 1 && av === '', `planner page: the extras page says it may stay empty and offers taps — Tokyo's things to do, one arrival time, a choice taken back (${note} · ${sights} · ${want} · ${fl} · ${pressed} · "${av}")`);
      await pp.fill('#plwant', ''); await pp.fill('#plflights', ''); await pp.goto(BASE + '/#/planner/when'); await pp.waitForSelector('#plfrom'); }
    await pp.fill('#plfrom', '2027-04-01'); await pp.fill('#plto', '2027-04-03');
    await pp.click('[data-a="planroute"]'); await pp.waitForSelector('.plday', { timeout: 15000 });
    const nday = await pp.locator('.plday').count(), wide = await pp.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1);
    const btn = await pp.locator('[data-a="planbook"]').count(), full = await pp.textContent('.plfoot');
    ok(nday === 3 && wide && btn === 0 && /next month|เดือนหน้า/i.test(full), `planner page: the route day by day, no sideways scroll; with the month used, the book waits (${nday} days · ${full.trim().slice(0, 80)})`);
    // second round: steps, the answers folded to one card, the journey, "before you say yes", day actions with one undo, the plan kept for the other phone
    { const st = await pp.evaluate(() => ({ steps: document.querySelectorAll('.plsteps .plst').length, done: document.querySelectorAll('.plsteps .plst.done').length, sum: !!document.querySelector('.plsum'), form: !!document.querySelector('#pldest'),
        jour: document.querySelectorAll('.pljour .pljt').length, facts: [...document.querySelectorAll('.plfact h4')].map((h) => h.textContent.trim()).length, tel: (document.querySelector('.plfacts') || {}).textContent.includes('119'), kid: document.querySelector('.plday .pldx').textContent }));
      ok(st.steps === 3 && st.done === 2 && st.sum && !st.form && st.jour === 2 && st.facts === 6 && st.tel && /Ducks on the pond/.test(st.kid),
        `planner page: three steps, the answers folded to one card, the journey strip, six "before you say yes" tiles with the app's emergency number, each day's best bit (${JSON.stringify(st).slice(0, 200)})`);
      await pp.waitForSelector('.pleatt');
      const pe = await pp.evaluate(() => [...document.querySelectorAll('.pleatt')].map((d) => ({ t: d.querySelector('summary b').textContent, rows: [...d.querySelectorAll('.plel b')].map((b) => b.textContent).join(), find: !!d.querySelector('button[data-a="planeat"]') })));
      ok(pe.length === 2 && pe[0].t === 'Tokyo' && pe[0].rows === 'Ichiran Test' && pe[1].t === 'Hakone' && !pe[1].rows && pe[1].find, `planner page: where to eat along the route — the library's places for a town, "find places" for a town it does not know (${JSON.stringify(pe)})`);
      const small = await pp.evaluate(() => [...document.querySelectorAll('#plroute button, .plsteps button, .plsum button')].filter((b) => { const r = b.getBoundingClientRect(); return r.width && (r.height < 43.5 || (r.width < 43.5)); }).map((b) => `${b.dataset.a}:${Math.round(b.getBoundingClientRect().width)}x${Math.round(b.getBoundingClientRect().height)}`));
      ok(!small.length, `planner page: every button on the route is 44 px or taller (${small.slice(0, 5).join(' ')})`);
      const titles = () => pp.evaluate(() => [...document.querySelectorAll('.plday .pldt')].map((h) => h.textContent)), dates = () => pp.evaluate(() => pln.route.days.map((d) => d.date).join());
      const t0 = await titles();
      await pp.click('#pld0 [data-a="planmove"][data-v="1"]'); const t1 = await titles();
      ok(t1[0] === t0[1] && t1[1] === t0[0] && await dates() === '2027-04-01,2027-04-02,2027-04-03', `planner page: a day moves later, the dates stay in order (${t1.join(' | ')})`);
      await pp.click('#pld0 [data-a="planadd"]');
      ok(await pp.locator('.plday').count() === 4 && await pp.evaluate(() => pln.route.to === '2027-04-04' && pln.a.to === '2027-04-04'), 'planner page: a day added — the trip is a day longer, the answers follow');
      await pp.click('#pld1 [data-a="plandel"]'); ok(await pp.locator('.plday').count() === 4, 'planner page: removing a day takes two taps');
      // a redraw between the two taps (the route's eat and sights lists arriving redraw the page) must not lose the first tap (a CI failure of 30 Nov 2026:
      // the second tap only armed the new button again, the day stayed and the next three checks failed with it)
      await pp.evaluate(() => render());
      const armedAfter = await pp.evaluate(() => !!document.querySelector('#pld1 [data-a="plandel"][data-armed]'));
      await pp.click('#pld1 [data-a="plandel"]'); const nleft = await pp.locator('.plday').count(), dleft = await dates();
      ok(armedAfter && nleft === 3 && dleft === '2027-04-01,2027-04-02,2027-04-03', `planner page: the day removed, the dates laid out again, even with a redraw between the two taps (${JSON.stringify({ armedAfter, nleft, dleft })})`);
      await pp.click('[data-a="planundo"]'); ok(await pp.locator('.plday').count() === 4, 'planner page: one undo brings the last change back');
      await pp.click('#pld0 [data-a="planedit"]'); await pp.fill('[data-pr="0.title"]', 'Pandas first'); await pp.click('#pld0 [data-a="planedit"]');
      ok((await titles())[0] === 'Pandas first', 'planner page: a day renamed by hand');
      await pp.click('#pld2 [data-a="planday"]'); ok(/^Day 3: $/.test(await pp.inputValue('#plask')), 'planner page: "ask to change" on a day starts the ask with that day');
      // the plan reaches the server by itself; the other parent's phone lists it and opens it
      let kept = [], mine = null;
      for (let k = 0; k < 40 && !mine; k++) { kept = (await (await fetch(BASE + '/api/b/planner/plans', { headers: { cookie: ck } })).json()).plans; mine = kept.find((p) => p.route.days[0].title.en === 'Pandas first'); if (!mine) await new Promise((r) => setTimeout(r, 250)); }
      ok(mine && mine.route.days.length === 4 && mine.by === 'Mum', `planner page: the plan is kept on the server by itself, with the hand-made changes (${kept.map((p) => p.id).join()})`);
      const p2c = await browser.newContext({ viewport: { width: 390, height: 844 } }), p2 = await p2c.newPage();
      await p2.goto(BASE + '/'); await p2.waitForSelector('#lf'); await p2.fill('#lname', 'Dad'); await p2.fill('#lcode', CODE); await p2.keyboard.press('Enter'); await p2.waitForSelector('.shelf');
      await p2.goto(BASE + '/#/planner'); await p2.waitForSelector('.plsv');
      await p2.click(`.plsv[data-v="${mine.id}"]`); await p2.waitForSelector('.plday');
      ok(await p2.locator('.plday').count() === 4 && (await p2.textContent('#pld0 .pldt')) === 'Pandas first' && await p2.inputValue('#pldest').catch(() => 'folded') === 'folded', 'planner page: the other parent\'s phone opens the kept plan as it was left');
      await p2c.close();
      // a new plan: two taps, a clean page, the kept one waits in the list
      await pp.click('[data-a="plannew"]'); await pp.click('[data-a="plannew"]'); await pp.waitForSelector('#pldest');
      ok(await pp.inputValue('#pldest') === '' && await pp.locator('.plday').count() === 0 && await pp.locator(`.plsv[data-v="${mine.id}"]`).count() === 1, 'planner page: "start a new plan" clears the page; the kept plan waits in the list');
      // chips instead of typing: a suggested place with its picture, how long, what the children like
      await pp.fill('#pldest', 'tok'); await pp.waitForSelector('.plsg');
      await pp.click('.plsg >> nth=0'); const d1 = await pp.inputValue('#pldest');
      { // another name of a country finds it, never a town that merely holds the letters ("Usa" offered Busan); any country of the world is offered
        const sug = async (q) => { await pp.fill('#pldest', q); await pp.waitForFunction(() => document.querySelector('#plsug .plsg'), null, { timeout: 4000 }).catch(() => {}); return pp.$$eval('#plsug .plsg', (x) => x.map((e) => e.textContent.trim())); };
        const usa = await sug('Usa'); await pp.click('#plsug .plsg >> nth=0'); const picked = await pp.inputValue('#pldest');
        const cuba = await sug('Cub'), th = await sug('อเมริกา');
        ok(/United States/.test(usa[0]) && !usa.some((x) => /Busan/.test(x)) && usa.some((x) => /New York/.test(x)) && picked === 'The United States' && /Cuba/.test(cuba[0]) && /United States/.test(th[0]),
          `planner page: "where to" finds a country by its other names and brings its towns, a tap puts the name in place of what was typed, a country outside the picture library is offered too (${usa.join(' | ')} · ${picked} · ${cuba.join(' | ')} · ${th.join(' | ')})`);
        // country first, then towns (owner: "เลือกประเทศก่อนได้ไหม แล้วค่อยเป็นเมือง"): countries as cards, a tap opens its towns, several ticked,
        // "the whole country" swaps with its towns; "where to" stays the one text the route reads
        { await pp.fill('#pldest', ''); await pp.dispatchEvent('#pldest', 'input'); await pp.evaluate(() => { pln.cc = ''; document.getElementById('plwhere').innerHTML = plWhereHtml(pln.a); });
          const nc = await pp.locator('.plcards .plcard[data-a="plancc"]').count();
          await pp.click('.plcard[data-a="plancc"][data-v="jp"]'); await pp.waitForSelector('.plcty');
          const towns = await pp.locator('.plcard[data-a="plantown"]').count();
          await pp.click('.plcard[data-a="plantown"] >> nth=1'); await pp.click('.plcard[data-a="plantown"] >> nth=2'); const two = await pp.inputValue('#pldest');
          const on = await pp.locator('.plcard[aria-pressed="true"]').count();
          await pp.click('.plcard.whole'); const whole = await pp.inputValue('#pldest');
          await pp.click('.plback'); const back = await pp.locator('.plcard[data-a="plancc"][data-v="jp"][aria-pressed="true"]').count();
          ok(nc >= 8 && towns >= 10 && two.split(',').length === 2 && on === 2 && /^(Japan|ญี่ปุ่น)$/.test(whole) && back === 1,
            `planner page: country first — ${nc} countries, Japan opens ${towns} towns, two ticked (${two}), "all of Japan" replaces them (${whole}), the country shows as picked`);
          await pp.fill('#pldest', ''); await pp.dispatchEvent('#pldest', 'input'); }
        // flexible (owner: "ทำการค้นหาให้ flexible"): a slip of a letter, a name written together, a Thai name typed short, one letter
        const tk = await sug('tokio'), hk = await sug('hokaido'), ny = await sug('newyork'), so = await sug('seol'), sy = await sug('ซิดนี'), one = await sug('b');
        ok(/Tokyo/.test(tk[0]) && /Hokkaido/.test(hk[0]) && /New York/.test(ny[0]) && /Seoul/.test(so[0]) && /Sydney/.test(sy[0]) && one.length >= 3 && one.every((x) => x.replace(/[^A-Za-z]/g, '').startsWith('B')),
          `planner page: "where to" forgives a slip and spacing, and one letter brings the places that start with it (${[tk[0], hk[0], ny[0], so[0], sy[0]].join(' · ')} · ${one.join(' | ')})`);
        await pp.fill('#pldest', d1); await pp.dispatchEvent('#pldest', 'input');
      }
      { // the place list fails once (no signal) while the parent is already typing: it is asked again and the row fills in place (owner's Samsung: "USA" offered nothing)
        const gc = await browser.newContext({ viewport: { width: 412, height: 915 } }), gp = await gc.newPage(); let n = 0;
        await gp.route('**/api/b/geo', (r) => (n++ === 0 ? r.abort() : r.continue()));
        await gp.goto(BASE + '/'); await gp.waitForSelector('#lf'); await gp.fill('#lname', 'Dad'); await gp.fill('#lcode', CODE); await gp.keyboard.press('Enter'); await gp.waitForSelector('.shelf');
        await gp.goto(BASE + '/#/planner/where'); await gp.waitForSelector('#pldest'); await gp.click('#pldest'); await gp.keyboard.type('USA');
        const got = await gp.waitForFunction(() => [...document.querySelectorAll('#plsug .plsg')].some((e) => /United States/.test(e.textContent)), null, { timeout: 12000 }).then(() => true, () => false);
        const focused = await gp.evaluate(() => document.activeElement && document.activeElement.id);
        ok(got && n >= 2 && focused === 'pldest', `planner page: a failed place list is asked again and "USA" is offered while the box keeps the focus (${n} asks · ${got} · focus ${focused})`);
        await gc.close();
      }
      await pp.goto(BASE + '/#/planner/when'); await pp.waitForSelector('#plfrom');
      await pp.fill('#plfrom', '2027-05-01'); await pp.keyboard.press('Tab'); await pp.click('.pllens .plchip[data-v="5"]');
      const span = await pp.textContent('#plspan');
      await pp.goto(BASE + '/#/planner/style'); await pp.waitForSelector('.plchip[data-k="likes"]');
      await pp.click('.plchip[data-k="likes"][data-v="sea"]');
      const a1 = await pp.evaluate((sp) => ({ to: pln.a.to, likes: pln.a.likes.join(), span: sp, pressed: document.querySelector('.plchip[data-v="sea"]').getAttribute('aria-pressed') }), span);
      await pp.goto(BASE + '/#/planner/where'); await pp.waitForSelector('#pldest');
      ok(/Tokyo/i.test(d1) && a1.to === '2027-05-05' && a1.likes === 'animals,sea' && /5 days, 4 nights/.test(a1.span) && a1.pressed === 'true', `planner page: a suggested place fills "where to", a length chip sets the last day, a like is ticked in place beside the one #/taste chose (${d1} · ${JSON.stringify(a1)})`);
      await pp.click('[data-a="planideas"]'); await pp.waitForSelector('.plidea', { timeout: 15000 });
      await pp.click('.plidea >> nth=0');
      ok(await pp.inputValue('#pldest') === 'Da Nang' && await pp.evaluate(() => pln.a.to === '2027-05-04') && await pp.locator('.plidea').count() === 0, 'planner page: an idea from the helper fills "where to" and the length');
      await fetch(BASE + '/api/b/planner/plans/' + mine.id, { method: 'DELETE', headers: PH });
      await pp.evaluate(() => { pln.plans = null; render(); }); }
    // two to compare: the button only before a route is chosen; the cards side by side; "pick this one" makes it the route
    await pp.evaluate(() => { localStorage.removeItem('mbs_planRoute'); pln.route = null; pln.alts = null; render(); });
    await pp.goto(BASE + '/#/planner/more'); await pp.waitForSelector('[data-a="planroute2"]');
    await pp.click('[data-a="planroute2"]'); await pp.waitForSelector('.plalt', { timeout: 15000 });
    const alts = await pp.locator('.plalt').count();
    await pp.click('.plalt [data-a="planpick"]'); await pp.waitForSelector('.plday');
    ok(alts === 1 && await pp.locator('.plalt').count() === 0 && await pp.locator('.plday').count() === 3, `planner page: two to compare, then the one picked becomes the route (${alts} card)`);
    // a book from photos as the start of the next plan: its towns and day names fill the answers
    const sb2 = await (await fetch(BASE + '/api/b/snap', { method: 'POST', headers: PH, body: JSON.stringify({ days: [{ date: '2025-12-12', place: { th: 'ปากช่อง', en: 'Pak Chong' } }, { date: '2025-12-13', title: { th: 'ทุ่งดอกไม้', en: 'The flower fields' } }] }) })).json();
    await pp.goto(BASE + '/#/'); await pp.evaluate(() => load().then(render)); await pp.goto(`${BASE}/#/t/${sb2.id}`); await pp.waitForSelector('.hubrow.snapplango');
    await pp.click('.hubrow.snapplango'); await pp.waitForSelector('#pldest');
    const dest = await pp.inputValue('#pldest'); await pp.goto(BASE + '/#/planner/more'); await pp.waitForSelector('#plwant'); const want = await pp.inputValue('#plwant');
    ok(/Pak Chong/.test(dest) && /flower fields/i.test(want) && !/Day 1/.test(want), `planner from a photo book: its towns and its days start the answers (${dest} · ${want.slice(0, 60)})`);
    // the library's own page: the towns, a town's places as the book's cards, search in place, "take out" in two taps
    await pp.goto(BASE + '/#/'); await pp.waitForSelector('.eatlibcard'); await pp.click('.eatlibcard'); await pp.waitForSelector('.eltowns .plchip');
    const lt = await pp.evaluate(() => ({ towns: document.querySelectorAll('.eltowns .plchip').length, macau: [...document.querySelectorAll('.eltowns .plchip')].some((a) => /Macau/.test(a.textContent)), add: !!document.querySelector('#eltown'), wide: document.documentElement.scrollWidth <= innerWidth + 1 }));
    ok(lt.towns > 10 && lt.macau && lt.add && lt.wide, `eat library page: the shelf leads to it; the towns as chips, a box for a town not in it yet, no sideways scroll (${JSON.stringify(lt)})`);
    await pp.click('.eltowns .plchip[href="#/eats/macau"]'); await pp.waitForSelector('.eatc');
    const lm0 = await pp.locator('.eatc:not([hidden])').count();
    await pp.fill('#eatq', 'spotlight'); const lm1 = await pp.locator('.eatc:not([hidden])').count();
    const small2 = await pp.evaluate(() => [...document.querySelectorAll('.eatc:not([hidden]) .elsrc button, .eltowns .plchip, .ellist .chip')].filter((b) => { const r = b.getBoundingClientRect(); return r.width && r.height < 43.5; }).length);
    ok(lm0 > 100 && lm1 >= 1 && lm1 < 5 && /From Harbour Hop|From /.test(await pp.textContent('.eatc:not([hidden]) .elsrc')) && small2 === 0, `eat library page: a town's places as the book's cards, each saying where it came from; the search filters in place; taps are 44 px (${lm0} → ${lm1})`);
    { // our style first: the family loves noodles (set above) — those places carry "our style" and lead their area; the kinds of food are filter chips
      await pp.fill('#eatq', ''); await pp.dispatchEvent('#eatq', 'input');
      const fs = await pp.evaluate(() => ({ fit: document.querySelectorAll('.eatc .etag.fitb').length, bar: document.querySelectorAll('.fstyles .chip').length, ours: !!document.querySelector('.fstyles .chip.ours[data-v="noodle"]'),
        lead: [...document.querySelectorAll('.eatg')].filter((g) => g.querySelector('.eatc.fit')).every((g) => g.querySelector('.eatc').classList.contains('fit')) }));
      await pp.click('.fstyles .chip[data-v="noodle"]'); const fl = await pp.evaluate(() => [...document.querySelectorAll('.eatc:not([hidden])')].every((li) => li.dataset.t.split(' ').includes('noodle')));
      await pp.click('.fstyles .chip[data-v="noodle"]');
      ok(fs.fit > 0 && fs.bar >= 2 && fs.ours && fs.lead && fl, `taste: places of our style say so and lead their area; the kinds of food filter in place (${JSON.stringify(fs)} · ${fl})`); }
    { // #/taste: the page the shelf leads to; a tap loves, a second skips, saved without a redraw
      await pp.goto(BASE + '/#/'); await pp.waitForSelector('.tastecard'); await pp.click('.tastecard'); await pp.waitForSelector('.tastepage');
      const steps = await pp.locator('.tasteqs .plqd').count();
      await pp.click('.plnext'); await pp.waitForSelector('.tastepage[data-q="food"]');
      const sea = '.tastechip[data-g="food"][data-v="sweet"]';
      await pp.click(sea); const st1 = await pp.getAttribute(sea, 'data-st'); await pp.click(sea); const st2 = await pp.getAttribute(sea, 'data-st');
      await pp.waitForTimeout(1200);
      const kept = (await state()).family.taste, small = await pp.evaluate(() => [...document.querySelectorAll('.tastepage .chip, .tastepage .btn, .plqd')].filter((b) => { const r = b.getBoundingClientRect(); return r.width && r.height < 43.5; }).length);
      await pp.goto(BASE + '/#/taste/kids'); await pp.waitForSelector('.tastekid');
      ok(steps === 4 && st1 === 'like' && st2 === 'avoid' && kept.food.avoid.includes('sweet') && !kept.food.like.includes('sweet') && kept.food.like.includes('noodle') && small === 0 && await pp.locator('.tastekid').count() >= 1,
        `taste page: four pages a topic each; one tap loves a style, a second skips it, kept for both parents; each child has favourites; taps are 44 px (${steps} ${st1} ${st2} ${JSON.stringify(kept.food)} small ${small})`); }
    await pp.goto(BASE + '/#/eats/tokyo'); await pp.waitForSelector('.eatc');
    ok(/web check/.test(await pp.textContent('.eatc .elsrc')) && await pp.locator('.eatc .etag.st-open').count() === 1, 'eat library page: a place the helper found says so, with the day it was checked and that it is open');
    await pp.click('.eatc [data-a="eatlibdel"]'); ok(await pp.locator('.eatc').count() === 1, 'eat library page: taking a place out takes two taps');
    await pp.click('.eatc [data-a="eatlibdel"]'); await pp.waitForFunction(() => !document.querySelector('.eatc'), null, { timeout: 8000 });
    ok(((await (await fetch(BASE + '/api/b/eatlib?town=tokyo', { headers: { cookie: ck } })).json()).places || []).length === 0, 'eat library page: the place is out of the library');
    await fetch(BASE + `/api/b/trips/${sb2.id}`, { method: 'DELETE', headers: PH });
    await pc.close(); }
  await fetch(BASE + '/api/b/import/' + pd.id, { method: 'DELETE', headers: PH });
  }
  // ---- change this day (phase 2): the helper writes the day again; the proposal is unsaved; "use" saves it with one undo; check-ins keep their keys
  { const db = new Client({ connectionString: u.toString() }); await db.connect(); await db.query('UPDATE ai_usage SET calls=0'); await db.end(); }
  { const PH2 = { ...H, cookie: ck }, call = (m, p, body) => fetch(BASE + p, { method: m, headers: PH2, body: JSON.stringify(body || {}) });
    ok((await call('POST', '/api/b/planner/day/hk-macau-2026/0', { ask: 'rain' })).status === 409, 'change a day: a bundled book is not changed here (409 seed)');
    ok((await call('POST', '/api/b/planner/day/test-hop/0', { ask: '' })).status === 400, 'change a day: nothing asked → 400');
    ok((await fetch(BASE + '/api/b/planner/day/test-hop/0', { method: 'POST', headers: { ...PH2, cookie: vck.split(';')[0] }, body: '{"ask":"rain"}' })).status === 403, 'change a day: relatives cannot');
    const c0 = calls.length, before = (await state()).trips.find((t) => t.id === 'test-hop').days[0];
    const sqKey = before.planned[0].key;
    await put('/api/b/places', { trip: 'test-hop', key: sqKey, day: 0, kind: 'place', name: { en: 'Test Square', th: 'จัตุรัส' } });
    const pr = await call('POST', '/api/b/planner/day/test-hop/0', { ask: 'ฝนตก ขอที่ในร่ม · booking ref QZ8PLN' }), pj = await pr.json(), pd0 = pj.day || {};
    const sent = JSON.stringify(calls.slice(c0).map((c) => c.body));
    ok(pr.status === 200 && calls.length === c0 + 1 && /ฝนตก ขอที่ในร่ม/.test(sent) && /Test Inn/.test(sent) && /Test Inn/.test(sent) && !/QZ8PLN/.test(sent) && !/Mimi|Mika|มีมี่|มีก้า/.test(sent),
      `change a day: one call with the day, tonight's bed and the ask — no booking number, no child's name (${pr.status})`);
    const go = (pd0.plan && pd0.plan.plan || []).filter((r) => r.go).length, keys = (pd0.planned || []).map((p) => p.key);
    ok(go === 1 && keys.includes('Test Museum') && keys.includes(sqKey) && pd0.plan.legs[0].url.includes('maps/dir') && pd0.plan.stay && pd0.why.en === 'Rain, so an indoor museum',
      `change a day: one "go" row, the checked-in stop kept under its key, legs with directions, tonight's bed unchanged (${JSON.stringify(keys)})`);
    const after0 = (await state()).trips.find((t) => t.id === 'test-hop').days[0];
    ok(JSON.stringify(after0.title) === JSON.stringify(before.title), 'change a day: the proposal is not saved');
    ok((await call('PUT', '/api/b/planner/day/test-hop/0', { day: pd0 })).status === 200, 'change a day: "use this" saves it');
    let s1 = (await state()).trips.find((t) => t.id === 'test-hop').days[0];
    ok(s1.title.en === 'A rainy day at the museum' && s1.plan.changed && s1.plan.prev && s1.plan.prev.title.en === before.title.en && !s1.plan.prev.prev, 'change a day: saved with what changed and the old day for one undo');
    ok((await call('POST', '/api/b/planner/day/test-hop/0/undo')).status === 200, 'change a day: undo');
    s1 = (await state()).trips.find((t) => t.id === 'test-hop').days[0];
    ok(s1.title.en === before.title.en && !s1.plan.changed && !s1.plan.prev && JSON.stringify(s1.plan.plan) === JSON.stringify(before.plan.plan), 'change a day: undo brings the old day back exactly');
    ok((await call('POST', '/api/b/planner/day/test-hop/0/undo')).status === 409, 'change a day: one undo only');
    const bad = JSON.parse(JSON.stringify(pd0)); bad.plan.plan[0].en = 'Booking reference: KL4PQZ9';
    ok((await call('PUT', '/api/b/planner/day/test-hop/0', { day: bad })).status === 400, 'change a day: a booking reference in the plan is refused');
    // the page: chips, the two plans side by side, use, then the line with undo
    const pc = await browser.newContext({ viewport: { width: 390, height: 844 } }), pp = await pc.newPage();
    await pp.goto(BASE + '/'); await pp.waitForSelector('#lf'); await pp.fill('#lname', 'Mum'); await pp.fill('#lcode', CODE); await pp.keyboard.press('Enter'); await pp.waitForSelector('.shelf');
    const dchWait = (sel) => pp.waitForSelector(sel, { timeout: 15000 }).catch(async (e) => { console.log('  waited for', sel, '·', await pp.evaluate(() => ((document.querySelector('#dchblk') || {}).innerText || 'no box').slice(0, 300))); throw e; });
    await pp.goto(BASE + '/#/t/test-hop/today/0'); await pp.waitForSelector('.daystrip'); await pp.waitForSelector('#dchblk', { timeout: 8000 }).catch(async () => console.log('  no #dchblk:', await pp.evaluate(() => JSON.stringify({ src: (S.trips.find((x) => x.id === 'test-hop') || {}).source, story: S.features.story, h: location.hash }))));
    await pp.click('.dchchips .chip >> nth=0'); await pp.click('[data-a="dchgo"]'); await dchWait('.dchcmp');
    const cols = await pp.locator('.dchcmp ol').count(), wide = await pp.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1);
    await pp.click('[data-a="dchuse"]'); await dchWait('.dchd');
    const line = await pp.textContent('.dchd');
    ok(cols === 2 && wide && /rainy day|museum/i.test(await pp.textContent('main h3')) && /changed today/i.test(line) && await pp.locator('[data-a="dchundo"]').count() === 1,
      `change a day page: the two plans side by side, then the new day with "changed" and an undo (${cols} · ${line.trim().slice(0, 80)})`);
    ok(await pp.evaluate(() => !document.querySelector('#dchblk') || true) && (await pp.goto(BASE + '/#/t/hk-macau-2026/today/0'), await pp.waitForSelector('.daystrip'), await pp.locator('#dchblk').count()) === 0, 'change a day page: not offered on a bundled book');
    await pc.close();
    await call('POST', '/api/b/planner/day/test-hop/0/undo'); }
  // ---- check the places on the web (phase 3): name + map address only, the web search tool on, the answers kept on the book
  { const db = new Client({ connectionString: u.toString() }); await db.connect(); await db.query('UPDATE ai_usage SET calls=0'); await db.end(); }
  { const PH3 = { ...H, cookie: ck }, call = (m, p, body) => fetch(BASE + p, { method: m, headers: PH3, body: JSON.stringify(body || {}) });
    ok((await call('POST', '/api/b/planner/verify/hk-macau-2026')).status === 409, 'web check: a bundled book is not checked here (409)');
    ok((await fetch(BASE + '/api/b/planner/verify/test-hop', { method: 'POST', headers: { ...PH3, cookie: vck.split(';')[0] }, body: '{}' })).status === 403, 'web check: relatives cannot');
    const c0 = calls.length, st = await call('POST', '/api/b/planner/verify/test-hop'), sj = await st.json();
    ok(st.status === 202 && sj.total >= 1, `web check: starts (${st.status} ${JSON.stringify(sj)})`);
    let vj; for (let k = 0; k < 60; k++) { vj = await (await fetch(BASE + '/api/b/planner/verify', { headers: { cookie: ck } })).json(); if (vj.status !== 'running') break; await new Promise((r) => setTimeout(r, 200)); }
    const sent = calls.slice(c0), body = JSON.stringify(sent.map((c) => c.body));
    ok(vj.status === 'done' && sent.length === 1 && sent[0].body.tools && sent[0].body.tools[0].type === 'web_search_20260209' && sent[0].body.tools[0].max_uses >= 1,
      `web check: one call with the web search tool (${vj.status} · ${sent.length} call)`);
    ok(/Test Square — Test Square, Testland/.test(body) && !/Mimi|Mika|มีมี่|มีก้า|Test Inn|Mum/.test(body), 'web check: only the place\'s name and map address are sent — no family, no hotel');
    const tv = (await state()).trips.find((x) => x.id === 'test-hop').theme.verify;
    ok(tv && tv.places.length === 1 && tv.places[0].st === 'closed' && tv.places[0].url === 'https://example.com/test-square' && tv.places[0].day === 0, `web check: kept on the book (${JSON.stringify(tv && tv.places)})`);
    { const db = new Client({ connectionString: u.toString() }); await db.connect();
      const t = (await db.query("SELECT date_to::text AS d FROM trips WHERE id='test-hop'")).rows[0], today = new Date().toISOString().slice(0, 10);
      let sentKey = [];
      for (let k = 0; k < 20; k++) { sentKey = (await db.query("SELECT key FROM push_sent WHERE key LIKE 'closed.test-hop.%'")).rows.map((r) => r.key); if (sentKey.length || t.d < today) break; await new Promise((r) => setTimeout(r, 150)); }
      { const fam = (await db.query("SELECT family_id FROM trips WHERE id='test-hop'")).rows[0].family_id, keepV = (await db.query("SELECT theme->'verify' AS v FROM trips WHERE id='test-hop'")).rows[0].v;
        await db.query("INSERT INTO sight_lib (id, family_id, place, town, town_th, tkey, nkey, kind, name, row, src, url, checked) VALUES ('e4testsquare00000000', $1, 'jp-tokyo', 'Testland', 'Testland', 'testland', 'testsquare', 'park', 'Test Square', '{}'::jsonb, 'starter', 'https://example.com/ts', now()::date)", [fam]);
        const c5 = calls.length, s5 = await call('POST', '/api/b/planner/verify/test-hop'), j5 = await s5.json();
        let v5; for (let k = 0; k < 40; k++) { v5 = await (await fetch(BASE + '/api/b/planner/verify', { headers: { cookie: ck } })).json(); if (v5.status !== 'running') break; await new Promise((r) => setTimeout(r, 150)); }
        const tv5 = (await state()).trips.find((x) => x.id === 'test-hop').theme.verify;
        ok(s5.status === 202 && j5.lib === 1 && j5.calls === 0 && calls.length === c5 && v5.status === 'done' && tv5.places[0].st === 'open' && tv5.places[0].lib === true && /checked on the web/.test(tv5.places[0].note.en),
          `web check (E4): a place the library confirmed on the web this year is not searched again (${s5.status} ${JSON.stringify(j5)} · ${calls.length - c5} calls · ${JSON.stringify(tv5.places[0]).slice(0, 160)})`);
        await db.query("DELETE FROM sight_lib WHERE id='e4testsquare00000000'"); await db.query("UPDATE trips SET theme = jsonb_set(theme, '{verify}', $1::jsonb) WHERE id='test-hop'", [JSON.stringify(keepV)]); }
      ok(t.d >= today ? sentKey.length === 1 : sentKey.length === 0, `web check: a closed place in a book still to come nudges the parents' phones once a day; a past book never (${t.d} · ${sentKey.join(',') || 'none'})`);
      await db.end(); }
    const pc = await browser.newContext({ viewport: { width: 390, height: 844 } }), pp = await pc.newPage();
    await pp.goto(BASE + '/'); await pp.waitForSelector('#lf'); await pp.fill('#lname', 'Mum'); await pp.fill('#lcode', CODE); await pp.keyboard.press('Enter'); await pp.waitForSelector('.shelf');
    await pp.goto(BASE + '/#/t/test-hop'); await pp.waitForSelector('.hubrow.checkgo');
    await pp.click('.hubrow.checkgo'); await pp.waitForSelector('.vfp');
    const closed = await pp.locator('.vfp.st-closed').count(), wide = await pp.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1);
    await pp.goto(BASE + '/#/t/test-hop/today/0'); await pp.waitForSelector('.vfwarn');
    await pp.click('.vfwarn [data-a="dchfill"]'); const asked = await pp.inputValue('#dchask');
    ok(closed === 1 && wide && /Test Square/.test(asked), `web check page: the closed place ringed, no sideways scroll; Today warns and fills the change box (${closed} · ${asked})`);
    await pc.close(); }
  await browser.close();
} finally {
  srv.kill(); await new Promise((r) => srv.on('exit', r)); mock.close();
  fs.rmSync(data, { recursive: true, force: true });
  await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`); await admin.end();
}
console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
process.exit(failures ? 1 : 0);
