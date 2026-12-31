import { Destination, Receiver, Rule, Settings, Status } from './contracts';
import { button, checkbox, details, element, input, labeled, select } from './dom';
import { amount, errorText, identifier, messageTypes } from './format';
import { tileTemplate } from './map';
import { enumText, t } from './strings';

interface Actions {
  time(value?: number): string;
  date(value: string): number | undefined;
  configure(settings: Settings, confirmMobile?: boolean): Promise<Status>;
  destinations(): Promise<Destination[]>;
  deleteRange(start: number, end: number, confirm: boolean, previewToken?: string): Promise<{ count: number; deleted?: number; preview_token?: string }>;
  refresh(): void;
}

function metric(label: string, value: string): HTMLElement {
  return element('div', {}, element('dt', { text: label }), element('dd', { text: value }));
}

function formAction(form: HTMLFormElement, label: string, run: () => Promise<string>): void {
  const note = element('p', { className: 'form-note' });
  note.setAttribute('role', 'status');
  const submit = element('button', { text: label, className: 'primary' });
  submit.type = 'submit';
  form.append(element('div', { className: 'form-actions' }, submit, note));
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    note.classList.remove('error');
    run().then(message => { note.textContent = message; }, error => {
      note.textContent = errorText(error);
      note.classList.add('error');
    }).finally(() => { submit.disabled = false; });
  });
}

function title(key: Parameters<typeof t>[0], ...children: HTMLElement[]): HTMLElement {
  return element('section', { className: 'card settings-card' }, element('h2', { text: t(key) }), ...children);
}

function archive(status: Status, settings: Settings, actions: Actions): HTMLElement {
  const retention = input('number', settings.retention_days == null ? '' : String(settings.retention_days), { min: '1', max: '36500', required: '' });
  const [unlimitedLabel, unlimited] = checkbox(t('unlimited'), settings.retention_days == null);
  const reserve = input('number', String(settings.reserve_mb ?? 128), { min: '1', max: '1048576', required: '' });
  const update = () => { retention.disabled = unlimited.checked; };
  unlimited.addEventListener('change', update);
  update();
  const form = element('form', {}, element('div', { className: 'form-grid' }, labeled(t('retention'), retention), labeled(t('reserve'), reserve)), unlimitedLabel);
  formAction(form, t('save'), async () => {
    await actions.configure({ retention_days: unlimited.checked ? null : Number(retention.value), reserve_mb: Number(reserve.value) });
    return t('saved');
  });
  const start = input('datetime-local', '', { required: '' });
  const end = input('datetime-local', '', { required: '' });
  const confirmed = element('div', { className: 'toolbar' });
  const deleteForm = element('form', {}, element('div', { className: 'form-grid' }, labeled(t('start'), start), labeled(t('end'), end)), confirmed);
  deleteForm.addEventListener('input', () => confirmed.replaceChildren());
  formAction(deleteForm, t('countDelete'), async () => {
    confirmed.replaceChildren();
    const from = actions.date(start.value), until = actions.date(end.value);
    if (from == null || until == null || from >= until) throw Error(t('badRange'));
    const previewRange = [start.value, end.value];
    const { count, preview_token } = await actions.deleteRange(from, until, false);
    if (start.value !== previewRange[0] || end.value !== previewRange[1]) return '';
    if (!count) return t('noneDelete');
    const note = element('p');
    note.setAttribute('role', 'status');
    const confirm = button(t('confirmDelete', { count }), () => {
      confirm.disabled = true;
      actions.deleteRange(from, until, true, preview_token).then(result => {
        confirmed.replaceChildren(note);
        note.textContent = t('deleted', { count: result.deleted ?? result.count });
        actions.refresh();
      }, error => {
        note.textContent = errorText(error);
        confirm.disabled = false;
      });
    }, 'danger');
    confirmed.append(confirm, note);
    return '';
  });
  return title('archive', element('dl', { className: 'metrics' }, metric(t('used'), amount(status.storage_bytes)), metric(t('free'), amount(status.free_bytes))), form, details(t('delete'), deleteForm));
}

function receivers(status: Status, settings: Settings, actions: Actions): HTMLElement {
  const [anyLabel, any] = checkbox(t('includeAll'), !settings.receivers?.length);
  const rows = new Map<string, { use: HTMLInputElement; nickname: HTMLInputElement }>();
  const listing = element('div', { className: 'receiver-list' });
  const add = (receiver: Receiver) => {
    const [include, use] = checkbox(t('included'), receiver.enabled ?? true);
    use.disabled = any.checked;
    const nickname = input('text', settings.receiver_names?.[receiver.id] ?? '', { placeholder: receiver.id, maxlength: '128' });
    const row = element('div', { className: 'receiver-row' }, element('strong', { text: receiver.id }), labeled(t('receiverName'), nickname), include,
      element('dl', { className: 'metrics compact' }, metric(t('sourceStatus'), enumText(receiver.status)), metric(t('lastReception'), actions.time(receiver.last_received_us)), metric(t('count'), String(receiver.received_count ?? 0))));
    rows.set(receiver.id, { use, nickname });
    listing.append(row);
  };
  for (const receiver of status.receivers ?? []) add(receiver);
  any.addEventListener('change', () => { for (const { use } of rows.values()) use.disabled = any.checked; });
  const receiverId = input('text', '', { maxlength: '128' });
  const addButton = button(t('addReceiver'), () => {
    const id = receiverId.value.trim();
    if (id && !rows.has(id)) add({ id, enabled: true });
    receiverId.value = '';
    receiverId.focus();
  });
  const form = element('form', {}, anyLabel, listing, element('div', { className: 'toolbar' }, labeled(t('receiverId'), receiverId), addButton));
  formAction(form, t('save'), async () => {
    const names: [string, string][] = [];
    const included = [];
    for (const [id, { use, nickname }] of rows) {
      if (nickname.value.trim()) names.push([id, nickname.value.trim()]);
      if (use.checked) included.push(id);
    }
    if (!any.checked && !included.length) throw Error(t('invalidReceiver'));
    await actions.configure({ receiver_names: Object.fromEntries(names), receivers: any.checked ? [] : included });
    return t('saved');
  });
  return title('receiverNames', form);
}

function tiles(settings: Settings, actions: Actions): HTMLElement {
  const source = select([['default', t('defaultTiles')], ['custom', t('customTiles')], ['grid', t('offlineMap')]],
    settings.tile_url ? 'custom' : settings.use_default_tiles === false ? 'grid' : 'default');
  const url = input('text', settings.tile_url ?? '', { maxlength: '500', placeholder: t('tileExample'), spellcheck: 'false' });
  const credit = input('text', settings.tile_attribution ?? '', { maxlength: '300' });
  const custom = element('div', { className: 'form-grid' }, labeled(t('tileUrl'), url), labeled(t('tileCredit'), credit));
  const update = () => { custom.hidden = source.value !== 'custom'; };
  source.addEventListener('change', update);
  update();
  const form = element('form', {}, element('p', { text: t('tilePrivacy') }), labeled(t('tileSource'), source), custom);
  formAction(form, t('save'), async () => {
    const template = source.value === 'custom' ? url.value.trim() : '';
    const attribution = source.value === 'custom' ? credit.value.trim() : '';
    if (source.value === 'custom' && (!tileTemplate(template) || !attribution)) throw Error(t('tileRequirements'));
    await actions.configure({ use_default_tiles: source.value === 'default', tile_url: template, tile_attribution: attribution });
    return t('saved');
  });
  return title('tileSettings', form);
}

export function updateNativeSummary(container: HTMLElement, status: Status): void {
  const summary = container.querySelector<HTMLElement>('[data-native-map-summary]');
  if (!summary) return;
  const native = status.native_map;
  const counts = native?.counts;
  const caption = status.settings?.native_map_enabled
    ? t('nativeMapNumbers', { limit: status.settings.native_map_limit ?? 100 }) : t('nativeMapDisabled');
  summary.replaceChildren(
    element('p', { text: caption }),
    ...(status.settings?.native_map_enabled ? [element('dl', { className: 'metrics compact' },
      metric(t('nativeMapRsu'), String(counts?.rsu ?? 0)),
      metric(t('nativeMapIntersection'), String(counts?.intersection ?? 0)),
      metric(t('nativeMapHazard'), String(counts?.hazard ?? 0)),
      metric(t('nativeMapMobile'), String(counts?.mobile ?? 0)),
      metric(t('nativeMapOmitted'), String(native?.omitted ?? 0)),
    )] : []),
    ...(native?.candidate_limit_reached ? [element('p', { text: t('nativeMapBounded') })] : []),
  );
}

function nativeMap(status: Status, settings: Settings, actions: Actions): HTMLElement {
  const [shareLabel, share] = checkbox(t('nativeMapShare'), settings.native_map_enabled ?? false);
  const [rsuLabel, rsu] = checkbox(t('nativeMapRsu'), settings.native_map_rsus ?? true);
  const [intersectionLabel, intersection] = checkbox(t('nativeMapIntersection'), settings.native_map_intersections ?? true);
  const [hazardLabel, hazard] = checkbox(t('nativeMapHazard'), settings.native_map_hazards ?? true);
  const [mobileLabel, mobile] = checkbox(t('nativeMapMobile'), settings.native_map_mobile ?? false);
  const [confirmLabel, confirm] = checkbox(t('nativeMapConfirm'), false);
  const days = input('number', String(settings.native_map_infrastructure_days ?? 30), { min: '1', max: '90', required: '' });
  const minutes = input('number', String(settings.native_map_mobile_minutes ?? 5), { min: '1', max: '60', required: '' });
  const limit = input('number', String(settings.native_map_limit ?? 100), { min: '1', max: '500', required: '' });
  const choices = element('fieldset', {}, element('div', { className: 'toolbar type-controls' },
    rsuLabel, intersectionLabel, hazardLabel, mobileLabel), confirmLabel,
    element('div', { className: 'form-grid' }, labeled(t('nativeMapDays'), days),
      labeled(t('nativeMapMobileMinutes'), minutes), labeled(t('nativeMapLimit'), limit)));
  const summary = element('div');
  summary.dataset.nativeMapSummary = '';
  const warning = element('p', { className: 'form-note', text: t('nativeMapPrivacy') });
  warning.id = 'native-map-privacy';
  share.setAttribute('aria-describedby', warning.id);
  const form = element('form', {}, shareLabel, warning, choices);
  let mobileActive = Boolean(settings.native_map_enabled && settings.native_map_mobile);
  const update = () => {
    choices.disabled = !share.checked;
    const needsConfirmation = share.checked && mobile.checked && !mobileActive;
    confirmLabel.hidden = !needsConfirmation;
    confirm.required = needsConfirmation;
    if (!needsConfirmation) confirm.checked = false;
  };
  share.addEventListener('change', update);
  mobile.addEventListener('change', update);
  update();
  const section = title('nativeMap', summary, form);
  updateNativeSummary(section, status);
  formAction(form, t('save'), async () => {
    const updated = await actions.configure({
      native_map_enabled: share.checked, native_map_rsus: rsu.checked,
      native_map_intersections: intersection.checked, native_map_hazards: hazard.checked,
      native_map_mobile: mobile.checked, native_map_infrastructure_days: Number(days.value),
      native_map_mobile_minutes: Number(minutes.value), native_map_limit: Number(limit.value),
    }, confirm.checked);
    mobileActive = Boolean(updated.settings?.native_map_enabled && updated.settings.native_map_mobile);
    updateNativeSummary(section, updated);
    update();
    return t('saved');
  });
  return section;
}

function notifications(settings: Settings, actions: Actions): HTMLElement {
  const companion = input('text', (settings.notify_companion_actions ?? []).join(', '), { spellcheck: 'false' });
  const companionForm = element('form', {}, labeled(t('companionActions'), companion));
  const list = element('div', { className: 'rule-list' });
  const rows = new Map<HTMLElement, { destination: HTMLSelectElement; values: () => Rule }>();
  const notice = element('p', { className: 'form-note' });
  notice.setAttribute('role', 'status');
  let available: Destination[] = [];
  const choices = (destination: string): [string, string][] => [
    ['', t('choose')], ...available.map((item): [string, string] => [item.id, item.name ?? item.id]),
    ...(destination && !available.some(item => item.id === destination) ? [[destination, destination] as [string, string]] : []),
  ];
  const loadDestinations = async () => {
    available = await actions.destinations();
    for (const { destination } of rows.values()) {
      const chosen = destination.value;
      const updated = select(choices(chosen), chosen);
      destination.replaceChildren(...updated.children);
      destination.value = chosen;
    }
    notice.textContent = available.length ? '' : t('noDestinations');
  };
  formAction(companionForm, t('save'), async () => {
    await actions.configure({ notify_companion_actions: companion.value.split(',').map(value => value.trim()).filter(Boolean) });
    await loadDestinations();
    return t('saved');
  });
  const add = (rule: Rule) => {
    const [enabledLabel, enabled] = checkbox(t('enabled'), rule.enabled);
    const destination = select(choices(rule.destination), rule.destination);
    const receiver = input('text', rule.receiver ?? '', { maxlength: '128' });
    const station = input('number', rule.station_id == null ? '' : String(rule.station_id), { min: '0', max: '4294967295' });
    const cooldown = input('number', String(rule.cooldown_seconds), { min: '1', max: '86400', required: '' });
    const [typeLabels, typeControls] = [...new Set([...messageTypes, ...rule.message_types])].map(type => checkbox(type, rule.message_types.includes(type))).reduce<[HTMLLabelElement[], HTMLInputElement[]]>((acc, [label, control]) => { acc[0].push(label); acc[1].push(control); return acc; }, [[], []]);
    const types = [...new Set([...messageTypes, ...rule.message_types])];
    const preview = element('p', { className: 'form-note' });
    const updatePreview = () => {
      const chosen = types.filter((_, index) => typeControls[index].checked);
      preview.textContent = `${t('notifyPreview')} · ${chosen.length ? chosen.join(', ') : t('all')} · ${receiver.value || t('all')} · ${destination.selectedOptions[0]?.textContent || t('choose')}`;
    };
    const fieldset = element('fieldset', { className: 'rule' }, enabledLabel,
      element('div', { className: 'form-grid' }, labeled(t('destination'), destination), labeled(t('receiver'), receiver), labeled(t('station'), station), labeled(t('cooldown'), cooldown)),
      element('div', { className: 'toolbar type-controls' }, ...typeLabels), preview);
    fieldset.append(button(t('removeRule'), () => { rows.delete(fieldset); fieldset.remove(); }));
    fieldset.addEventListener('input', updatePreview);
    updatePreview();
    rows.set(fieldset, { destination, values: () => ({ enabled: enabled.checked, destination: destination.value, message_types: types.filter((_, index) => typeControls[index].checked), receiver: receiver.value.trim(), station_id: identifier(station.value), cooldown_seconds: Number(cooldown.value) }) });
    list.append(fieldset);
  };
  for (const rule of settings.notify_rules ?? []) add(rule);
  const rules = element('form', {}, element('p', { text: t('rulesHelp') }), list, button(t('addRule'), () => {
    if (rows.size < 30) add({ enabled: false, destination: '', cooldown_seconds: 60, message_types: [] });
  }), notice);
  formAction(rules, t('save'), async () => {
    await actions.configure({ notify_rules: [...rows.values()].map(row => row.values()) });
    return t('saved');
  });
  void loadDestinations().catch(error => { notice.textContent = errorText(error); });
  return title('notifications', companionForm, rules);
}

export function settingsView(status: Status, actions: Actions): HTMLElement {
  const settings = status.settings ?? {};
  const counters = Object.entries(status.counters ?? {}).map(([key, value]) => metric(key.replaceAll('_', ' '), String(value)));
  return element('div', { className: 'settings-grid' }, archive(status, settings, actions), receivers(status, settings, actions),
    tiles(settings, actions), nativeMap(status, settings, actions), notifications(settings, actions),
    title('diagnostics', element('dl', { className: 'metrics' }, ...counters)));
}
