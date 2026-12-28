const byId = (id) => document.getElementById(id);
const form = byId('search-form');
const button = byId('search-button');
const regionType = byId('region-type');
const locationField = byId('location');
const download = byId('download');
const state = byId('result-state');
const resultData = byId('result-data');
const resultDetail = byId('result-detail');
const industryList = byId('industries');
const number = new Intl.NumberFormat();

const examples = {
  metro: 'Memphis', county: 'Shelby, TN', state: 'TN',
  city: 'Memphis, TN', zip: '38103, 38104', near: 'Memphis, TN, 25mi',
};
let catalog;
let csvUrl;
let searching = false;

function showState(mode, title, detail) {
  resultData.hidden = true;
  resultDetail.hidden = true;
  download.hidden = true;
  state.hidden = false;
  state.dataset.mode = mode;
  byId('state-title').textContent = title;
  byId('state-detail').textContent = detail;
  if (csvUrl) URL.revokeObjectURL(csvUrl);
  csvUrl = undefined;
}

function updateIndustries() {
  const choices = [...industryList.querySelectorAll('input')];
  const count = choices.filter((choice) => choice.checked).length;
  for (const choice of choices) choice.disabled = count >= 6 && !choice.checked;
  button.disabled = searching || count === 0;
}

function updateLocation() {
  const kind = regionType.value;
  const options = kind === 'metro' ? catalog.metros.map((name) => [name, name]) :
    kind === 'state' ? catalog.states.map(({ id, name }) => [id, name]) : [];
  const entries = options.map(([value, label]) => {
    const option = document.createElement('option');
    option.value = value;
    option.label = label;
    return option;
  });
  byId('location-options').replaceChildren(...entries);
  locationField.placeholder = examples[kind];
  locationField.inputMode = kind === 'zip' ? 'text' : 'search';
  byId('location-example').textContent = `Example: ${examples[kind]}`;
}

function textElement(tag, value, cssClass) {
  const element = document.createElement(tag);
  element.textContent = value;
  if (cssClass) element.className = cssClass;
  return element;
}

function renderResults(data) {
  const { summary, preview, csv, filename } = data;
  if (summary.leads === 0) {
    showState('empty', 'No leads matched', 'Try a wider region or relax the grade and contact filters.');
    return;
  }
  const metrics = [
    ['Leads', summary.leads], ['Grade A', summary.by_grade.A ?? 0],
    ['With phone', summary.with_phone], ['With email', summary.with_email],
  ].map(([label, value]) => {
    const metric = document.createElement('div');
    metric.className = 'metric';
    metric.append(textElement('dt', label), textElement('dd', number.format(value)));
    return metric;
  });
  byId('metrics').replaceChildren(...metrics);

  const rows = preview.map((lead) => {
    const row = document.createElement('tr');
    const business = document.createElement('td');
    business.append(textElement('span', lead.company, 'company'), textElement('span', lead.place, 'hint'));
    const contact = document.createElement('td');
    contact.className = 'contact';
    contact.append(textElement('span', lead.phone || lead.email || '—'));
    if (lead.phone && lead.email) contact.append(textElement('span', lead.email, 'hint'));
    const grade = document.createElement('td');
    grade.append(textElement('span', lead.grade, 'grade'));
    row.append(business, textElement('td', lead.industry), contact, grade);
    return row;
  });
  byId('lead-rows').replaceChildren(...rows);
  byId('preview-note').textContent = preview.length < summary.leads ?
    `Showing ${number.format(preview.length)} of ${number.format(summary.leads)} leads. The CSV includes all results.` :
    `Showing all ${number.format(summary.leads)} leads.`;
  resultDetail.textContent = `${summary.region} · Overture ${summary.overture_release}`;
  resultDetail.hidden = false;
  csvUrl = URL.createObjectURL(new Blob(['\uFEFF', csv], { type: 'text/csv;charset=utf-8' }));
  download.href = csvUrl;
  download.download = filename;
  download.hidden = false;
  state.hidden = true;
  resultData.hidden = false;
  resultDetail.setAttribute('role', 'status');
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (button.disabled) return;
  const payload = new FormData(form);
  searching = true;
  button.disabled = true;
  button.textContent = 'Searching…';
  showState('running', 'Searching business listings', 'Keep this page open while Apex prepares your CSV.');
  try {
    const response = await fetch('/api/search', { method: 'POST', body: payload });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data) {
      throw new Error(data?.error ?? 'The search did not finish. Try a smaller region or run it again.');
    }
    renderResults(data);
  } catch (error) {
    showState('error', 'Search could not finish', error.message);
  } finally {
    searching = false;
    updateIndustries();
    button.textContent = 'Find leads';
  }
});

async function loadCatalog() {
  try {
    const response = await fetch('/api/catalog');
    if (!response.ok) throw new Error('Industry catalog unavailable');
    catalog = await response.json();
    const choices = catalog.industries.map(({ id, name }) => {
      const label = document.createElement('label');
      const option = document.createElement('input');
      option.type = 'checkbox';
      option.name = 'industry';
      option.value = id;
      option.checked = id === 'hvac';
      label.append(option, document.createTextNode(id === 'hvac' ? 'HVAC' : name));
      return label;
    });
    industryList.replaceChildren(...choices);
    byId('limit').max = catalog.max_results;
    updateLocation();
    updateIndustries();
    industryList.addEventListener('change', updateIndustries);
    regionType.addEventListener('change', () => {
      locationField.value = '';
      updateLocation();
    });
  } catch {
    showState('error', 'Search setup is unavailable', 'Reload this page to try again.');
  }
}

loadCatalog();
