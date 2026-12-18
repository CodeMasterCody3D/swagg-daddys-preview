const businessDate = () => {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts();
  return ['year', 'month', 'day'].map(type => parts.find(part => part.type === type).value).join('-');
};
const day = (date, offset) => {
  const value = new Date(date + 'T12:00Z');
  value.setUTCDate(value.getUTCDate() + offset);
  return value.toISOString().slice(0, 10);
};
const time = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', hour: 'numeric', minute: '2-digit' });
const dateLabel = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' });
const fields = [
  ['name', 'Customer name'], ['phone', 'Phone', 'tel'], ['address', 'Vehicle address'],
  ['year', 'Vehicle year'], ['make', 'Make'], ['model', 'Model'], ['service', 'Requested repair or service'],
  ['start', 'Appointment date and time', 'datetime-local'], ['duration', 'Repair time (minutes)', 'number'],
  ['travel', 'Travel buffer before job (minutes)', 'number'], ['labor', 'Estimated labor ($)', 'number'],
  ['status', 'Job status', 'select'], ['notes', 'Notes', 'textarea']
];

export function mountSchedule(host, { api, openRequest, openInvoice, onSaved }) {
  const create = (tag, text, parent) => {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    if (parent) parent.append(node);
    return node;
  };
  const button = (parent, label, action) => {
    const node = create('button', label, parent);
    node.type = 'button';
    node.className = 'button secondary compact';
    node.addEventListener('click', action);
    return node;
  };
  const top = create('div', '', host);
  top.className = 'schedule-actions';
  const notice = create('p', '', host);
  notice.setAttribute('role', 'status');
  create('p', 'Drive times are estimated between jobs on the same day. Enter a street address or use a work order with GPS. Allow extra time for traffic.', host);
  const calendar = create('div', '', host);
  const dashboard = create('div', '', host);
  dashboard.className = 'schedule-dashboard';
  const dialog = create('dialog', '', host);
  dialog.setAttribute('aria-labelledby', 'schedule-editor-title');
  let book, generation = 0, date = businessDate(), view = 'Day';
  button(top, 'New appointment', () => edit({ kind: 'appointment' }));
  button(top, 'Block time', () => edit({ kind: 'block' }));
  button(top, 'Refresh', () => refresh());

  async function refresh() {
    const current = ++generation;
    try {
      const result = await api('/schedule');
      if (current !== generation) return false;
      book = result;
      notice.textContent = '';
      render();
      return true;
    } catch (error) {
      if (current === generation) notice.textContent = error.message;
      return false;
    }
  }

  function render() {
    const today = businessDate();
    const tomorrow = day(today, 1);
    const sorted = [...book.items].sort((a, b) => a.start.localeCompare(b.start));
    const jobs = sorted.filter(item => item.kind === 'appointment');
    const active = jobs.filter(item => !['Cancelled', 'Completed'].includes(item.status));
    function list(parent, entries) {
      for (const item of entries) {
        const row = create('div', '', parent);
        row.className = 'schedule-entry';
        const when = time.format(new Date(item.start + 'Z'));
        button(row, when + ' · ' + (item.name || 'Unavailable'), () => edit(item));
        create('p', [item.kind === 'block' ? 'Until ' + item.end.replace('T', ' ') : [item.year, item.make, item.model].filter(Boolean).join(' '), item.service || item.notes, item.status, item.drive ? (item.drive.minutes === null ? 'Drive time unavailable · use a manual buffer' : 'Estimated drive: ' + item.drive.minutes + ' min') : ''].filter(Boolean).join(' · '), row);
      }
    }

    calendar.replaceChildren();
    const toolbar = create('div', '', calendar);
    toolbar.className = 'schedule-actions';
    for (const option of ['Day', 'Week', 'Month']) {
      const toggle = button(toolbar, option, () => { view = option; render(); });
      toggle.setAttribute('aria-pressed', String(view === option));
    }
    function move(direction) {
      if (view === 'Month') {
        const value = new Date(date.slice(0, 7) + '-01T12:00Z');
        value.setUTCMonth(value.getUTCMonth() + direction);
        date = value.toISOString().slice(0, 10);
      } else date = day(date, direction * (view === 'Week' ? 7 : 1));
      render();
    }
    button(toolbar, 'Previous', () => move(-1));
    button(toolbar, 'Today', () => { date = today; render(); });
    button(toolbar, 'Next', () => move(1));
    const picker = create('input', '', toolbar);
    picker.type = 'date';
    picker.value = date;
    picker.setAttribute('aria-label', 'Calendar date');
    picker.addEventListener('change', () => { if (picker.value) { date = picker.value; render(); } });

    const grid = create('div', '', calendar);
    grid.className = 'schedule-grid schedule-' + view.toLowerCase();
    const monthStart = date.slice(0, 7) + '-01';
    const anchor = view === 'Month' ? monthStart : date;
    const weekday = new Date(anchor + 'T12:00Z').getUTCDay();
    const start = view === 'Day' ? date : day(anchor, -weekday);
    for (let i = 0; i < (view === 'Day' ? 1 : view === 'Week' ? 7 : 42); i++) {
      const current = day(start, i);
      const cell = create('section', '', grid);
      if (view === 'Month' && !current.startsWith(date.slice(0, 7))) cell.classList.add('muted');
      create('h3', dateLabel.format(new Date(current + 'T12:00Z')), cell);
      list(cell, sorted.filter(item => item.kind === 'block'
        ? item.start < day(current, 1) + 'T00:00' && item.end > current + 'T00:00'
        : item.start.startsWith(current)));
    }
    dashboard.replaceChildren();
    for (const [title, entries] of [
      ['Today’s appointments', active.filter(item => item.start.startsWith(today))],
      ['Tomorrow’s appointments', active.filter(item => item.start.startsWith(tomorrow))],
      ['Upcoming jobs', active.filter(item => item.start.slice(0, 10) > tomorrow)],
      ['Jobs awaiting confirmation', active.filter(item => item.status === 'Scheduled')],
      ['Completed jobs', jobs.filter(item => item.status === 'Completed').reverse()],
      ['Unscheduled work orders', book.requests]
    ]) {
      const section = create('section', '', dashboard);
      section.className = 'panel';
      create('h3', title, section);
      if (!entries.length) create('p', 'None', section);
      if (entries !== book.requests) {
        for (const item of entries) {
          create('strong', dateLabel.format(new Date(item.start + 'Z')), section);
          list(section, [item]);
        }
      } else for (const request of entries) {
        create('p', [request.name, request.vehicle, request.issue].filter(Boolean).join(' · '), section);
        button(section, 'Schedule Job', () => fromRequest(request));
      }
    }
  }

  async function fromRequest(request) {
    if (!await refresh()) return;
    const specs = request.vehicleSpecs || {};
    const [year = '', make = '', ...model] = (request.vehicle || '').match(/^\d{4}\s+.+/)?.[0].split(/\s+/) || [];
    edit(book.items.find(item => item.requestId === request.id) || {
      kind: 'appointment', requestId: request.id, name: request.name, phone: request.phone,
      address: request.location, year: specs.year || year, make: specs.make || make,
      model: specs.model || model.join(' ') || request.vehicle, service: request.issue, notes: request.details
    });
  }

  async function edit(item) {
    if (!book && !await refresh()) return;
    const revision = book.revision;
    const block = item.kind === 'block';
    dialog.replaceChildren();
    create('h2', block ? 'Unavailable time' : item.id ? 'Edit appointment' : 'New appointment', dialog).id = 'schedule-editor-title';
    if (item.drive) create('p', item.drive.minutes === null ? 'Drive time unavailable. Enter a manual travel buffer.' : 'Estimated drive from previous job: ' + item.drive.minutes + ' min. A larger manual buffer takes precedence.', dialog);
    const form = create('form', '', dialog);
    form.className = 'schedule-form';
    const definitions = block ? [['start', 'Unavailable from', 'datetime-local'], ['end', 'Unavailable until', 'datetime-local'], ['notes', 'Notes', 'textarea']] : fields;
    const defaults = { start: date + 'T09:00', end: date + 'T17:00', duration: 60, travel: 0, status: 'Scheduled' };
    for (const [name, title, type = 'text'] of definitions) {
      const label = create('label', title, form);
      const control = create(['select', 'textarea'].includes(type) ? type : 'input', '', label);
      control.name = name;
      if (control.tagName === 'INPUT') control.type = type;
      if (type === 'select') for (const status of book.statuses) control.add(new Option(status, status));
      if (type === 'number') {
        control.min = name === 'duration' ? '1' : '0';
        control.step = name === 'labor' ? '0.01' : '1';
      }
      control.required = ['name', 'service', 'start', 'end', 'duration'].includes(name);
      control.value = item[name] ?? defaults[name] ?? '';
    }
    const status = create('p', '', form);
    status.setAttribute('role', 'status');
    const actions = create('div', '', form);
    actions.className = 'schedule-actions';
    const saveButton = create('button', 'Save', actions);
    saveButton.className = 'button compact';
    button(actions, 'Close', () => dialog.close());
    if (item.requestId) {
      button(actions, 'View work order', () => { dialog.close(); openRequest(item.requestId); });
      button(actions, 'Open invoice', () => { dialog.close(); openInvoice(item.requestId); });
    }
    if (item.id && block) button(actions, 'Remove block', () => persist({ remove: true }));
    if (item.id && !block && item.status !== 'Cancelled') button(actions, 'Cancel appointment', () => { if (confirm('Cancel this appointment?')) persist({ ...item, status: 'Cancelled' }); });
    const values = () => Object.fromEntries(new FormData(form));
    async function persist(changes) {
      const buttons = [...actions.querySelectorAll('button')];
      for (const control of buttons) control.disabled = true;
      try {
        await api('/schedule', { method: 'PUT', body: JSON.stringify({ ...changes, kind: item.kind, id: item.id, requestId: item.requestId, revision }) });
        dialog.close();
        await refresh();
        onSaved();
      } catch (error) {
        status.textContent = error.message;
        if (error.code === 'schedule_overlap' && !actions.querySelector('[data-override]')) {
          const override = button(actions, 'Save and allow overlap', () => { if (form.reportValidity()) persist({ ...values(), override: true }); });
          override.dataset.override = 'true';
        }
      } finally {
        for (const control of buttons) control.disabled = false;
      }
    }
    form.addEventListener('submit', event => { event.preventDefault(); persist(values()); });
    if (!dialog.open) dialog.showModal();
  }

  return { refresh, fromRequest, reset() { generation++; book = null; calendar.replaceChildren(); dashboard.replaceChildren(); dialog.close(); dialog.replaceChildren(); } };
}
