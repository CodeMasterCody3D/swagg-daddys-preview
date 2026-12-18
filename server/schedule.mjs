import { randomUUID } from 'node:crypto';
import { drivingMinutes, locateServiceAddress, parsePoint } from './route.mjs';

export const statuses = ['New Request', 'Needs Scheduling', 'Scheduled', 'Confirmed', 'On My Way', 'In Progress', 'Waiting on Parts', 'Completed', 'Cancelled'];
const legacy = ['New', 'Contacted', 'Scheduled', 'Scheduled', 'Scheduled', 'In progress', 'In progress', 'Completed', 'Cancelled'];
const key = 'schedule/book';
const fields = { name: 200, phone: 100, address: 500, year: 12, make: 120, model: 200, service: 1000, notes: 4000 };

function reject(message, status = 400, code) {
  throw Object.assign(new Error(message), { scheduleStatus: status, code });
}

function minute(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) reject('Enter a valid local date and time.');
  const date = new Date(value + ':00Z');
  if (!Number.isFinite(+date) || date.toISOString().slice(0, 16) !== value) reject('Enter a valid local date and time.');
  return +date / 60000;
}

function interval(item) {
  const start = minute(item.start);
  return item.kind === 'block' ? [start, minute(item.end)] : [start - Math.max(item.travel, item.drive?.minutes ?? 0), start + item.duration];
}

export function createSchedule(store, { locate = locateServiceAddress, drive = drivingMinutes } = {}) {
  async function updateTravel(items, changedId) {
    const jobs = items.filter(item => item.kind === 'appointment' && item.status !== 'Cancelled')
      .sort((a, b) => a.start.localeCompare(b.start) || a.id.localeCompare(b.id));
    const updated = new Map();
    await Promise.all(jobs.map(async (job, index) => {
      const previous = jobs[index - 1];
      if (previous?.start.slice(0, 10) !== job.start.slice(0, 10)) {
        if (job.drive) updated.set(job.id, { ...job, drive: null });
        return;
      }
      if (job.id !== changedId && previous.id !== changedId && job.drive?.from === previous.id) return;
      const minutes = previous.point && job.point ? await drive(previous.point, job.point) : null;
      updated.set(job.id, { ...job, drive: { from: previous.id, minutes } });
    }));
    return items.map(item => updated.get(item.id) ?? item);
  }

  async function read() {
    const entry = await store.get(key);
    return { items: entry?.value.items ?? [], revision: entry?.etag ?? null };
  }

  function project(record, items) {
    const item = items.find(candidate => candidate.requestId === record.id);
    if (!item) return record;
    return { ...record, status: legacy[statuses.indexOf(item.status)], appointmentStatus: item.status, completedAt: item.completedAt ?? null };
  }

  async function write(items, revision) {
    if (!await store.put(key, { items }, revision)) reject('The schedule changed. Refresh and try again.', 409);
  }

  async function save(body, now) {
    const { items, revision } = await read();
    if (body.revision !== revision) reject('The schedule changed. Refresh and try again.', 409);
    const previous = items.find(item => item.id === body.id);
    if (body.id && !previous) reject('Schedule entry not found.', 404);
    if (previous && previous.kind !== body.kind) reject('The entry type cannot be changed.');
    if (body.remove === true) {
      if (previous?.kind !== 'block') reject('Only unavailable time can be removed.');
      await write(items.filter(item => item.id !== body.id), revision);
      return { removed: true };
    }
    const item = { id: previous?.id ?? randomUUID(), kind: body.kind, start: body.start };
    minute(item.start);
    if (item.kind === 'block') {
      item.end = body.end;
      if (minute(item.end) <= minute(item.start)) reject('End time must be after start time.');
      item.notes = String(body.notes ?? '').slice(0, 4000);
    } else if (item.kind === 'appointment') {
      item.requestId = previous ? previous.requestId : body.requestId || null;
      const request = item.requestId ? await store.get('requests/' + item.requestId) : null;
      if (item.requestId && !previous) {
        if (!request || request.value.deletedAt) reject('Work order unavailable.', 404);
        if (items.some(other => other.requestId === item.requestId)) reject('This work order already has an appointment.', 409);
      }
      for (const [field, limit] of Object.entries(fields)) {
        item[field] = String(body[field] ?? '').trim();
        if (item[field].length > limit) reject('An appointment field is too long.');
      }
      if (!item.name || !item.service) reject('Customer name and requested service are required.');
      item.duration = Number(body.duration);
      item.travel = Number(body.travel ?? 0);
      item.labor = body.labor === '' || body.labor == null ? null : Number(body.labor);
      if (!Number.isInteger(item.duration) || item.duration < 1 || item.duration > 10080 ||
          !Number.isInteger(item.travel) || item.travel < 0 || item.travel > 1440 ||
          (item.labor !== null && (!Number.isFinite(item.labor) || item.labor < 0))) reject('Enter valid repair minutes, travel minutes and labor price.');
      if (!statuses.includes(body.status)) reject('Choose a valid appointment status.');
      item.status = body.status;
      const gps = request?.value.gps;
      const gpsPoint = gps && item.address === request.value.location
        ? parsePoint(gps.latitude + ',' + gps.longitude) : null;
      item.point = gpsPoint ?? (previous?.address === item.address && previous.point
        ? previous.point : item.status === 'Cancelled' ? null : await locate(item.address));
      item.drive = previous?.drive ?? null;
      if (item.status === 'Completed') item.completedAt = previous?.completedAt ?? new Date(now()).toISOString();
    } else reject('Choose an appointment or unavailable time.');

    const candidate = [...items.filter(other => other.id !== item.id), item];
    const updated = item.kind === 'appointment' ? await updateTravel(candidate, item.id) : candidate;
    const original = new Map(items.map(entry => [entry.id, entry]));
    for (const entry of updated) {
      if (body.override === true || entry.status === 'Cancelled') continue;
      const prior = original.get(entry.id);
      const [start, end] = interval(entry);
      if (prior && prior.status !== 'Cancelled' && interval(prior).every((value, i) => value === [start, end][i])) continue;
      if (updated.some(other => {
        if (other.id === entry.id || other.status === 'Cancelled') return false;
        const [otherStart, otherEnd] = interval(other);
        return start < otherEnd && otherStart < end;
      })) reject('Repair time, travel time or unavailable time overlaps another booking. Adjust the times or allow the overlap.', 409, 'schedule_overlap');
    }

    await write(updated, revision);
    return updated.find(entry => entry.id === item.id);
  }

  async function syncLegacy(requestId, status, now) {
    const { items, revision } = await read();
    const item = items.find(candidate => candidate.requestId === requestId);
    if (!item || legacy[statuses.indexOf(item.status)] === status) return;
    await save({ ...item, revision, status: statuses[legacy.indexOf(status)] }, now);
  }

  return { read, project, save, syncLegacy };
}
