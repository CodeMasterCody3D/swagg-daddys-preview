import { statuses as appointmentStatuses, createSchedule } from './schedule.mjs';
import { normalizeVin, validVin, specFields } from '../vin-core.js';
import { createPushService, validDeviceId, clientNotificationConfig } from './push.mjs';
import { randomUUID } from 'node:crypto';
import { findManuals, manualResponse } from './manuals.mjs';
import { createManualBrowser, ManualError } from './manual-browser.mjs';
import { createInvoices } from './invoices.mjs';
import { drivingMiles, parsePoint } from './route.mjs';
import { createVehicleResearch } from './vehicle-research.mjs';
import { LensReadError, MAX_LENS_PHOTO_BYTES, readGoogleVinPhoto } from './lens.mjs';
import { configured, ownerAccount, ownerAccounts, cookieValue, digest, sessionCookie, SESSION_MS, token, verifyPassword } from './auth.mjs';

export const MAX_MEDIA_BYTES = 4 * 1024 * 1024;
const MAX_BODY_BYTES = MAX_MEDIA_BYTES + 65536;
const STATUSES = ['New', 'Contacted', 'Scheduled', 'In progress', 'Completed', 'Cancelled'];
const idPattern = /^\d{13}-[0-9a-f-]{36}$/;
class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const fail = (status, message) => { throw new HttpError(status, message); };
const text = (value, max, required = true) => {
  if (typeof value !== 'string' || (required && !value.trim()) || value.length > max) fail(400, 'Please check the form fields.');
  return value.trim();
};
const customerText = (value,max) => typeof value === 'string' ? value.trim().slice(0,max) : '';
const safeName = value => value.replace(/[^a-zA-Z0-9._ -]/g, '_').slice(0, 100) || 'attachment';
const publicRecord = r => r; // Returned only after session authorization; never on public submission.

async function limitedBody(request, max, message = 'Files are too large. Keep all attachments under 4 MB combined.') {
  if (Number(request.headers.get('content-length') || 0) > max) fail(413, message);
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks = []; let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) { await reader.cancel(); fail(413, message); }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}
async function jsonBody(request, max = 16384) {
  if (!request.headers.get('content-type')?.startsWith('application/json')) fail(415, 'JSON is required.');
  try { return JSON.parse(Buffer.from(await limitedBody(request, max)).toString()); }
  catch (error) { if (error instanceof HttpError) throw error; fail(400, 'Invalid JSON.'); }
}

function validMedia(bytes, mime) {
  const head = Buffer.from(bytes);
  if (mime === 'image/jpeg') return head[0] === 255 && head[1] === 216 && head[2] === 255;
  if (mime === 'image/png') return head.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
  if (mime === 'image/gif') return /^GIF8[79]a/.test(head.subarray(0, 6).toString());
  if (mime === 'image/webp') return head.subarray(0,4).toString() === 'RIFF' && head.subarray(8,12).toString() === 'WEBP';
  if (mime === 'video/mp4' || mime === 'video/quicktime') return head.subarray(4,8).toString() === 'ftyp';
  if (mime === 'video/webm') return head.subarray(0,4).equals(Buffer.from([26,69,223,163]));
  return false;
}

// The adapter uses conditional writes, so rate limits and owner edits are safe across function instances.
export function createApi({ store, invoices = null, routeMiles = drivingMiles, scheduleRouting, env = process.env, now = Date.now, lensReader = readGoogleVinPhoto, research = createVehicleResearch(), manualBrowser = createManualBrowser(), notifications = createPushService({store, env, now}) }) {
  const schedule = createSchedule(store, scheduleRouting);
  const invoiceStore = invoices || createInvoices({ store, now });
  async function throttle(key, limit, windowMs) {
    for (let attempt = 0; attempt < 6; attempt++) {
      const entry = await store.get('limits/' + key);
      const active = entry && entry.value.until > now();
      const value = active ? { ...entry.value } : { count: 0, until: now() + windowMs };
      if (value.count >= limit) fail(429, 'Too many attempts. Please try again in 15 minutes.');
      value.count++;
      if (await store.put('limits/' + key, value, entry?.etag)) return;
    }
    fail(429, 'Please wait a moment and try again.');
  }
  async function session(request) {
    const raw = cookieValue(request);
    if (!/^[a-f0-9]{64}$/.test(raw)) fail(401, 'Please sign in.');
    const key = 'sessions/' + digest(raw);
    const entry = await store.get(key);
    if (!entry) fail(401, 'Please sign in.');
    const account = ownerAccount(env, entry.value.username ?? (env.OWNER_USERNAME || 'owner'));
    if (!account || entry.value.expires <= now() || entry.value.authVersion !== digest(account.passwordHash)) {
      await store.remove(key); fail(401, 'Your session has expired. Please sign in again.');
    }
    return { ...entry.value, username: account.username, key };
  }
  function sameOrigin(request) {
    if (request.headers.get('origin') !== new URL(request.url).origin) fail(403, 'Please open the owner dashboard on its secure host.');
  }

  return async function handle(request, context = {}) {
    const url = new URL(request.url);
    const route = url.pathname.replace(/^\/api/, '') || '/';
    const origin = request.headers.get('origin');
    const allowedPublic = [url.origin, ...(env.PUBLIC_SITE_ORIGINS || 'https://codemastercody3d.github.io,https://swaggdaddys.com,https://www.swaggdaddys.com').split(',').map(v => v.trim())];
    const publicIntake = route === '/requests' && ['POST','OPTIONS'].includes(request.method);
    const publicHealth = route === '/health' && ['GET','OPTIONS'].includes(request.method);
    const publicLens = route === '/vin/photo' && ['POST','OPTIONS'].includes(request.method);
    const headers = new Headers({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Vary': 'Origin', 'Referrer-Policy': 'no-referrer' });
    if ((publicIntake || publicHealth || publicLens) && allowedPublic.includes(origin)) headers.set('Access-Control-Allow-Origin', origin);
    const json = (value, status = 200, extra = {}) => {
      const h = new Headers(headers); h.set('Content-Type', 'application/json');
      for (const [key,value] of Object.entries(extra)) h.set(key, value);
      return new Response(JSON.stringify(value), { status, headers: h });
    };
    try {
      if (request.method === 'OPTIONS') {
        if ((!publicIntake && !publicHealth && !publicLens) || !allowedPublic.includes(origin)) fail(403, 'Origin not allowed.');
        headers.set('Access-Control-Allow-Methods', publicHealth ? 'GET, OPTIONS' : 'POST, OPTIONS');
        headers.set('Access-Control-Allow-Headers', 'Content-Type');
        return new Response(null, { status: 204, headers });
      }
      if (route === '/health' && request.method === 'GET') return json({ ready: configured(env), googleLens:env.GOOGLE_LENS_ENABLED === 'true' });

      if (publicLens && request.method === 'POST') {
        if (!origin || !allowedPublic.includes(origin)) fail(403, 'Origin not allowed.');
        if (env.GOOGLE_LENS_ENABLED !== 'true') fail(503, 'Google Lens is not available. Choose a clear VIN barcode photo or type the VIN.');
        await throttle('lens-' + digest(context.ip || 'unknown'), 5, 15 * 60 * 1000);
        await throttle('lens-global', 60, 60 * 60 * 1000);
        if (!request.headers.get('content-type')?.startsWith('multipart/form-data;')) fail(415, 'A VIN photo is required.');
        const bytes = await limitedBody(request, MAX_LENS_PHOTO_BYTES + 16384, 'The VIN photo is too large. Crop it and retry.');
        let form;
        try { form = await new Request(request.url, {method:'POST',headers:{'Content-Type':request.headers.get('content-type')},body:bytes}).formData(); }
        catch { fail(400, 'The VIN photo could not be read.'); }
        if (form.get('google_consent') !== 'yes') fail(400, 'Use the VIN photo scanner after reviewing the Google Lens notice.');
        const files = form.getAll('photo'); const photo = files[0];
        if (files.length !== 1 || !photo || typeof photo === 'string' || !photo.size) fail(400, 'Choose one VIN photo.');
        if (photo.size > MAX_LENS_PHOTO_BYTES) fail(413, 'The VIN photo is too large. Crop it and retry.');
        const data = await photo.arrayBuffer();
        if (!['image/jpeg','image/png','image/webp'].includes(photo.type) || !validMedia(data, photo.type)) fail(415, 'Use a JPG, PNG, or WebP VIN photo.');
        try { return json(await lensReader(data)); }
        catch (error) {
          const code = error instanceof LensReadError ? error.code : 'unavailable';
          const message = code === 'verification'
            ? 'Google requires verification. This reader has stopped. Choose a clear VIN barcode photo or type the VIN.'
            : code === 'busy' ? 'Google is busy. Choose a clear VIN barcode photo or type the VIN.'
            : 'Google could not read this photo. Choose a clear VIN barcode photo, select the VIN area and retry, or type the VIN.';
          return json({error:message,code},503);
        }
      }

      if (!configured(env)) fail(503, 'Owner access has not been activated yet. Please call or text 205-492-8772.');
      // The customer's invoice link. The 128-bit token is the only key; nothing else is public.
      const invoiceView = route.match(/^\/invoice\/([a-f0-9]{32})$/);
      if (invoiceView && request.method === 'GET') {
        await throttle('invoice-view-' + digest(context.ip || 'unknown'), 60, 15 * 60 * 1000);
        const invoice = await invoiceStore.byToken(invoiceView[1]);
        if (!invoice) fail(404, 'This invoice link is not valid. Please call or text 205-492-8772.');
        return json(invoice);
      }

      if (route === '/login' && request.method === 'POST') {
        sameOrigin(request);
        await throttle('login-' + digest(context.ip || 'unknown'), 8, 15 * 60 * 1000);
        const body = await jsonBody(request, 2048);
        const username = text(body?.username, 100);
        const password = body?.password;
        if (typeof password !== 'string' || !password || password.length > 256) fail(400, 'Enter your password.');
        const account = ownerAccount(env, username);
        // Unknown usernames still perform a password derivation before failing.
        const correct = await verifyPassword(password, (account || ownerAccounts(env)[0]).passwordHash);
        if (!account || !correct) fail(401, 'Username or password is incorrect.');
        const raw = token(); const csrf = token();
        // Re-login replaces the session in this browser instead of leaving it usable.
        const previous = cookieValue(request);
        if (/^[a-f0-9]{64}$/.test(previous)) await store.remove('sessions/' + digest(previous));
        await store.put('sessions/' + digest(raw), { csrf, username: account.username, expires: now() + SESSION_MS, authVersion: digest(account.passwordHash) });
        return json({ csrf, username: account.username }, 200, { 'Set-Cookie': sessionCookie(raw) });
      }

      if (publicIntake && request.method === 'POST') {
        if (!origin || !allowedPublic.includes(origin)) fail(403, 'Origin not allowed.');
        await throttle('intake-' + digest(context.ip || 'unknown'), 5, 15 * 60 * 1000);
        if (!request.headers.get('content-type')?.startsWith('multipart/form-data;')) fail(415, 'A service request form is required.');
        const bytes = await limitedBody(request, MAX_BODY_BYTES);
        let form;
        try { form = await new Request(request.url, { method: 'POST', headers: { 'Content-Type': request.headers.get('content-type') }, body: bytes }).formData(); }
        catch { fail(400, 'The form could not be read.'); }
        if (form.get('website')) return json({ received: true }, 202); // Honeypot; no customer data is stored.
        const record = {
          id: `${now()}-${randomUUID()}`, createdAt: new Date(now()).toISOString(), updatedAt: new Date(now()).toISOString(),
          name: customerText(form.get('name'),100) || 'Name not provided', phone: customerText(form.get('phone'),80), vehicle: customerText(form.get('vehicle'),160) || 'Vehicle details not provided',
          location: customerText(form.get('location'),120) || 'Location not provided', urgency: customerText(form.get('urgency'),80) || 'Not specified', issue: customerText(form.get('issue'),160) || 'Service request',
          details: customerText(form.get('details'),2000), status: 'New', notes: '', media: []
        };
        record.vinSubmitted = customerText(form.get('vin'),80);
        const candidateVin = normalizeVin(record.vinSubmitted);
        record.vin = validVin(candidateVin) ? candidateVin : '';
        record.vehicleSpecs = {};
        if (record.vin && form.get('vin_specs')) {
          try {
            const specs = JSON.parse(customerText(form.get('vin_specs'),2048));
            if (specs && typeof specs === 'object' && !Array.isArray(specs)) for (const key of Object.keys(specFields)) {
              const value=customerText(specs[key],120);if(value)record.vehicleSpecs[key]=value;
            }
          } catch { /* Uncertain vehicle details never block a service request. */ }
        }
        const digits=record.phone.replace(/\D/g,'');
        record.dialNumber = digits.length>=7 && digits.length<=15 && /^[+\d\s().-]+$/.test(record.phone) ? (record.phone.startsWith('+')?'+':'')+digits : '';
        if (form.get('location_consent') !== 'yes') fail(400, 'Please accept the service request disclosure.');
        record.consentAt = record.createdAt;
        const lat = form.get('latitude'); const lng = form.get('longitude');
        if (lat || lng) {
          const latitude = Number(lat), longitude = Number(lng), accuracy = Number(form.get('location_accuracy'));
          if (lat && lng && Number.isFinite(latitude) && Number.isFinite(longitude) && Math.abs(latitude)<=90 && Math.abs(longitude)<=180 && Number.isFinite(accuracy) && accuracy>=0) record.gps={latitude,longitude,accuracy};
        }
        const files = form.getAll('issue_media').filter(f => typeof f !== 'string' && f.size > 0);
        if (files.length > 3 || files.reduce((sum,f) => sum + f.size, 0) > MAX_MEDIA_BYTES) fail(413, 'Choose up to 3 files, under 4 MB combined.');
        if (files.filter(f => f.type.startsWith('video/')).length > 1) fail(400, 'Choose at most one video.');
        const uploads = [];
        for (const file of files) {
          const data = await file.arrayBuffer();
          if (!validMedia(data, file.type)) fail(415, 'Use JPG, PNG, GIF, WebP, MP4, MOV, or WebM files.');
          const id = randomUUID();
          record.media.push({ id, name: safeName(file.name), type: file.type, size: file.size });
          uploads.push({ key: `media/${record.id}/${id}`, data });
        }
        const saved = [];
        try {
          for (const upload of uploads) { await store.putBytes(upload.key, upload.data); saved.push(upload.key); }
          await store.put('requests/' + record.id, record);
        } catch (error) {
          await Promise.allSettled(saved.map(key => store.remove(key))); throw error;
        }
        try { await notifications.notify(context.waitUntil?.bind(context),record); await notifications.schedule?.(record); } catch { console.error('Owner notification delivery unavailable'); }
        return json({ received: true, reference: record.id }, 201);
      }

      const auth = await session(request);
      if (route === '/session' && request.method === 'GET') return json({ username: auth.username, csrf: auth.csrf, notificationsReady: notifications.ready, notificationConfig: clientNotificationConfig(env) });
      const researchMatch=route.match(/^\/vehicles\/([A-HJ-NPR-Z0-9]{17})\/research$/);
      const researchDetail=route.match(/^\/research\/(safety|economy)\/(\d{1,8})$/);
      if((researchMatch||researchDetail)&&request.method==='GET') {
        await throttle('research-'+digest(auth.key),30,60*1000);
        try {return json(researchMatch?await research.lookup(researchMatch[1]):await research.detail(researchDetail[1],researchDetail[2]));}
        catch {return json({error:'Vehicle research is unavailable right now. Check the VIN and try again, or use the provider links.'},502);}
      }
      // Manuals finder (owner/manuals.js): LEMON pages, their images and VIN decoding,
      // read server-side because the owner CSP allows only same-origin requests.
      if(route.startsWith('/manuals/')&&request.method==='GET') {
        const manualHeaders={'Cache-Control':'private, max-age=900','Content-Security-Policy':"default-src 'none'; frame-ancestors 'none'",'X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer'};
        try {
          if(route==='/manuals/page') {
            await throttle('manual-pages-'+digest(auth.key),120,60*1000);
            const page=await manualBrowser.page(url.searchParams.get('path')||'');
            return new Response(new Blob([page.html]).stream(),{headers:{...manualHeaders,'Content-Type':'text/html; charset=utf-8','X-Lemon-Host':page.host}});
          }
          if(route==='/manuals/image') {
            const image=await manualBrowser.image(url.searchParams.get('path')||'');
            return new Response(image.bytes,{headers:{...manualHeaders,'Content-Type':image.type}});
          }
          const vinMatch=route.match(/^\/manuals\/vin\/([A-HJ-NPR-Z0-9]{17})$/);
          if(vinMatch) {
            await throttle('research-'+digest(auth.key),30,60*1000);
            return json(await manualBrowser.vin(vinMatch[1]));
          }
        }catch(error){
          if(error instanceof ManualError)return json({error:error.message},error.status);
          throw error;
        }
      }
      if (['POST','PATCH','DELETE','PUT'].includes(request.method)) {
        sameOrigin(request);
        if (request.headers.get('x-csrf-token') !== auth.csrf) fail(403, 'Please reload the dashboard and try again.');
      }
      if (route === '/logout' && request.method === 'POST') {
        await store.remove(auth.key);
        await notifications.signOut(auth);
        return json({ signedOut: true }, 200, { 'Set-Cookie': sessionCookie('', 0) });
      }
      if (route === '/notifications/device' && ['POST','DELETE'].includes(request.method)) {
        const body=await jsonBody(request,8192);
        if(!validDeviceId(body?.id))fail(400,'Invalid notification device.');
        if(request.method==='DELETE'){await notifications.remove(body.id);return json({enabled:false});}
        if(!notifications.ready)fail(503,'Push notifications have not been connected yet.');
        try { await notifications.register(body.id,body.token,auth); }
        catch(error){fail(400,error.message);}
        return json({enabled:true});
      }
      if (route === '/schedule' && ['GET', 'PUT'].includes(request.method)) {
        if (request.method === 'PUT') {
          const body = await jsonBody(request, 16384);
          if (!body || typeof body !== 'object') fail(400, 'Invalid schedule update.');
          if (body.requestId && !idPattern.test(body.requestId)) fail(400, 'Invalid work order.');
          const saved = await schedule.save(body, now);
          if (saved.requestId) {
            try { await notifications.checked?.(saved.requestId); }
            catch { console.error('Unable to clear the work order reminder'); }
          }
          return json(saved);
        }
        const book = await schedule.read();
        const linked = new Set(book.items.map(item => item.requestId));
        const requests = [];
        for (const key of (await store.keys('requests/')).sort().reverse()) {
          if (linked.has(key.slice('requests/'.length))) continue;
          const entry = await store.get(key);
          if (entry && !entry.value.deletedAt && !['Completed', 'Cancelled'].includes(entry.value.status)) requests.push(publicRecord(entry.value));
        }
        return json({ ...book, requests, statuses: appointmentStatuses });
      }
      if (route === '/requests' && request.method === 'GET') {
        const before = url.searchParams.get('before');
        if (before && !idPattern.test(before)) fail(400, 'Invalid page.');
        const trash = url.searchParams.get('view') === 'trash';
        const keys = (await store.keys('requests/')).sort().reverse().filter(key => !before || key < 'requests/' + before);
        const matches = [];
        const scheduleItems = (await schedule.read()).items;
        for (const key of keys) {
          const entry = await store.get(key);
          if (entry && Boolean(entry.value.deletedAt) === trash) {
            matches.push({ ...publicRecord(schedule.project(entry.value, scheduleItems)), revision:entry.etag });
            if (matches.length === 51) break;
          }
        }
        return json({ items:matches.slice(0,50), next:matches.length>50 ? matches[49].id : null, statuses:STATUSES });
      }
      const manualMatch=route.match(/^\/requests\/(\d{13}-[0-9a-f-]{36})\/manuals$/);
      if(manualMatch&&request.method==='GET') {
        const entry=await store.get('requests/'+manualMatch[1]);
        if(!entry)fail(404,'Request not found.');
        await throttle('manuals-'+digest(auth.key),30,60*1000);
        try{return manualResponse(await findManuals(entry.value));}
        catch{return manualResponse({vehicle:entry.value.vehicle,specs:entry.value.vehicleSpecs||{},options:[],browseUrl:'https://lemon-manuals.la/',message:'The automatic manual lookup is temporarily unavailable. Browse LEMON to select this vehicle, or use the CHARM backup.'});}
      }
      const historyMatch = route.match(/^\/vehicles\/([A-HJ-NPR-Z0-9]{17})\/history$/);
      if (historyMatch && request.method === 'GET') {
        const before = url.searchParams.get('before');
        if (before && !idPattern.test(before)) fail(400, 'Invalid page.');
        const keys = (await store.keys('requests/')).sort().reverse().filter(key => !before || key < 'requests/' + before);
        const matches = [];
        const scheduleItems = (await schedule.read()).items;
        for (const key of keys) {
          const entry = await store.get(key);
          if (entry?.value.vin === historyMatch[1] && !entry.value.deletedAt) { matches.push(schedule.project(entry.value, scheduleItems)); if (matches.length === 51) break; }
        }
        return json({items:matches.slice(0,50),next:matches.length>50 ? matches[49].id : null});
      }
      // Opening a request in the owner app marks it checked: its reminders stop.
      // Driving miles from the owner's current location to a customer (mileage fee).
      if (route === '/route' && request.method === 'GET') {
        const from = parsePoint(url.searchParams.get('from')), to = parsePoint(url.searchParams.get('to'));
        if (!from || !to) fail(400, 'Both locations are needed to work out mileage.');
        await throttle('route-' + digest(auth.key), 30, 60 * 1000);
        return json(await routeMiles(from, to));
      }
      // Direct owner invoice access, independent of request browsing or request trash.
      if (route === '/invoices' && request.method === 'GET') {
        const view = url.searchParams.get('view') || 'new';
        const before = url.searchParams.get('before') || '';
        if (!['new','unpaid','paid','void'].includes(view) || (before && !idPattern.test(before))) fail(400, 'Invalid invoice filter.');
        return json(await invoiceStore.list({ view, before, query:(url.searchParams.get('q') || '').trim().slice(0,120) }));
      }
      if (route === '/invoices/new' && request.method === 'GET') return json(invoiceStore.draft());
      if (route === '/invoices' && request.method === 'POST') {
        const saved = await invoiceStore.create(await jsonBody(request, 65536));
        if (saved.conflict) fail(409, 'Please retry saving this invoice.');
        return json(saved.invoice, 201);
      }
      const directInvoice = route.match(/^\/invoices\/(\d{13}-[0-9a-f-]{36})$/);
      if (directInvoice && ['GET','PUT'].includes(request.method)) {
        const invoice = await invoiceStore.read(directInvoice[1]);
        if (!invoice) fail(404, 'Invoice not found.');
        if (request.method === 'GET') return json(invoice);
        const saved = await invoiceStore.save({ id:directInvoice[1] }, await jsonBody(request, 65536));
        if (saved.conflict) fail(409, 'This invoice changed. Reload it before saving.');
        return json(saved.invoice);
      }
      // Owner invoice for a request: read (a fresh draft if none yet) and save.
      const invoiceMatch = route.match(/^\/requests\/(\d{13}-[0-9a-f-]{36})\/invoice$/);
      if (invoiceMatch && ['GET','PUT'].includes(request.method)) {
        const entry = await store.get('requests/' + invoiceMatch[1]);
        if (!entry || entry.value.deletedAt) fail(404, 'Request not found.');
        if (request.method === 'GET') return json(await invoiceStore.get(entry.value));
        const saved = await invoiceStore.save(entry.value, await jsonBody(request, 65536));
        if (saved.conflict) fail(409, 'This invoice changed. Reload it before saving.');
        return json(saved.invoice);
      }
      const seenMatch = route.match(/^\/requests\/(\d{13}-[0-9a-f-]{36})\/seen$/);
      if (seenMatch && request.method === 'POST') { await notifications.checked?.(seenMatch[1]); return json({ checked:true }); }
      const match = route.match(/^\/requests\/([^/]+)(?:\/media\/([a-f0-9-]{36})|\/(restore))?$/);
      if (!match || !idPattern.test(match[1])) fail(404, 'Not found.');
      const key = 'requests/' + match[1];
      const entry = await store.get(key);
      if (!entry) fail(404, 'Request not found.');
      if (match[2] && request.method === 'GET') {
        const file = entry.value.media.find(f => f.id === match[2]);
        if (!file) fail(404, 'Attachment not found.');
        const data = await store.getBytes(`media/${match[1]}/${match[2]}`);
        if (!data) fail(404, 'Attachment not found.');
        headers.set('Content-Type', file.type);
        headers.set('Content-Disposition', `attachment; filename="${file.name}"`);
        headers.set('Content-Security-Policy', "default-src 'none'; sandbox");
        return new Response(data, { headers });
      }
      if (!match[2] && !match[3] && request.method === 'GET') return json({ ...schedule.project(entry.value, (await schedule.read()).items), revision: entry.etag });
      if (!match[2] && !match[3] && request.method === 'PATCH') {
        const body = await jsonBody(request);
        if (!body || typeof body !== 'object') fail(400, 'Invalid update.');
        if (entry.value.deletedAt) fail(409, 'Restore this request before editing it.');
        if (!STATUSES.includes(body.status)) fail(400, 'Choose a valid status.');
        const notes = text(body.notes ?? '', 4000, false);
        if (body.revision !== entry.etag) fail(409, 'This request changed. Reload it before saving.');
        const record = { ...entry.value, status: body.status, notes, updatedAt: new Date(now()).toISOString() };
        if (body.status === 'Completed' && entry.value.status !== 'Completed') record.completedAt = record.updatedAt;
        if (!await store.put(key, record, entry.etag)) fail(409, 'This request changed. Reload it before saving.');
        await schedule.syncLegacy(match[1], body.status, now);
        await notifications.checked?.(match[1]);
        const latest = await store.get(key);
        return json({ ...schedule.project(latest.value, (await schedule.read()).items), revision: latest.etag });
      }
      if ((!match[2] && !match[3] && request.method === 'DELETE') || (match[3] === 'restore' && request.method === 'POST')) {
        const body = await jsonBody(request,2048);
        if (body?.revision !== entry.etag) fail(409, 'This request changed. Reload it before trying again.');
        const restoring = match[3] === 'restore';
        if (restoring !== Boolean(entry.value.deletedAt)) fail(409, restoring ? 'This request is already active.' : 'This request is already in Trash.');
        const record = { ...entry.value, updatedAt:new Date(now()).toISOString() };
        if (restoring) delete record.deletedAt;
        else record.deletedAt = record.updatedAt;
        if (!await store.put(key,record,entry.etag)) fail(409, 'This request changed. Reload it before trying again.');
        if (!restoring) await notifications.checked?.(match[1]);
        return json({ ...record, revision:(await store.get(key)).etag });
      }
      fail(405, 'Method not allowed.');
    } catch (error) {
      if (error.scheduleStatus) return json({ error: error.message, code: error.code }, error.scheduleStatus);
      if (error instanceof HttpError) return json({ error: error.message }, error.status);
      // Do not log the request, credentials, GPS, customer fields, or upload contents.
      console.error('Owner inbox operation failed:', error?.name || 'Error');
      return json({ error: 'The service is temporarily unavailable. Please try again or call 205-492-8772.' }, 503);
    }
  };
}
