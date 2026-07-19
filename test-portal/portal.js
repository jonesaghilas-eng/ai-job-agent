document.addEventListener('DOMContentLoaded', () => {
  const body = document.body;
  const page = body.dataset.page;

  if (page === 'apply') initApplyPage();

  if (body.dataset.injectDomChanges === '1') {
    setTimeout(() => {
      domChangeFields();
      window.domChangesApplied = true;
    }, 1000);
  }
});

function initApplyPage() {
  const step = document.body.dataset.step;
  if (step === '2') initExperienceRows();
  if (step === '3') loadSkills();
  if (step === '4') initFileInputs();
}

function domChangeFields() {
  const form = document.getElementById('main-form');
  if (!form) return;
  const inputs = form.querySelectorAll('input, select, textarea');
  for (const el of inputs) {
    if (el.name) {
      el.name = el.name + '-changed';
    }
    if (el.id) {
      const newId = el.id + '-changed';
      const label = form.querySelector(`label[for="${el.id}"]`);
      if (label) label.htmlFor = newId;
      el.id = newId;
    }
  }
}

function initExperienceRows() {
  const container = document.getElementById('experience-rows');
  const addBtn = document.getElementById('add-experience');
  if (!container || !addBtn) return;

  container.addEventListener('click', (e) => {
    if (e.target.classList.contains('remove-row')) {
      e.target.closest('.experience-row').remove();
    }
  });

  addBtn.addEventListener('click', () => {
    const rows = container.querySelectorAll('.experience-row');
    const nextIdx = rows.length ? Math.max(...Array.from(rows).map((r) => parseInt(r.dataset.index, 10))) + 1 : 1;
    const row = document.createElement('div');
    row.className = 'experience-row';
    row.dataset.index = nextIdx;
    const suffix = window.domChangesApplied ? '-changed' : '';
    row.innerHTML = `
      <div class="field"><label>Employer *</label><input type="text" name="employer_${nextIdx}${suffix}" required></div>
      <div class="field"><label>Role *</label><input type="text" name="role_${nextIdx}${suffix}" required></div>
      <div class="field"><label>Years *</label><input type="number" name="years_${nextIdx}${suffix}" required></div>
      <div class="field"><label>Description</label><textarea name="description_${nextIdx}${suffix}"></textarea></div>
      <button type="button" class="remove-row">Remove</button>
    `;
    container.appendChild(row);
  });
}

async function loadSkills() {
  const container = document.getElementById('skills-container');
  if (!container) return;
  try {
    const res = await fetch('/api/skills');
    const skills = await res.json();
    const selected = (document.body.dataset.selectedSkills || '').split(',').filter(Boolean);
    container.innerHTML = '';
    for (const skill of skills) {
      const id = 'skill-' + skill.replace(/\s+/g, '-');
      const label = document.createElement('label');
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.value = skill;
      checkbox.name = window.domChangesApplied ? 'skills-changed' : 'skills';
      checkbox.id = id;
      if (selected.includes(skill)) checkbox.checked = true;
      label.appendChild(checkbox);
      label.appendChild(document.createTextNode(skill));
      container.appendChild(label);
    }
  } catch (_e) {
    void _e;
    container.innerHTML = '<p class="error">Failed to load skills.</p>';
  }
}

function initFileInputs() {
  const form = document.getElementById('main-form');
  if (!form) return;
  form.addEventListener('submit', (e) => {
    const inputs = form.querySelectorAll('input[type="file"]');
    for (const input of inputs) {
      if (input.files && input.files[0]) {
        const ext = input.files[0].name.split('.').pop().toLowerCase();
        if (!['pdf', 'doc', 'docx', 'txt'].includes(ext)) {
          e.preventDefault();
          alert('Invalid file type: ' + input.files[0].name);
          return;
        }
      }
    }
  });
}
