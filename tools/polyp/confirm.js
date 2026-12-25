// Safe confirmation modal where Enter/Space confirms and any other key cancels.
export class ConfirmDialog {
  constructor() {
    this.isOpen = false;
    this._resolve = null;

    this.backdrop = document.createElement('div');
    this.backdrop.className = 'modal-backdrop hidden';

    this.box = document.createElement('div');
    this.box.className = 'confirm-dialog';

    this.titleEl = document.createElement('h3');
    this.msgEl = document.createElement('p');
    this.hintEl = document.createElement('span');
    this.hintEl.className = 'hint';
    this.hintEl.textContent = 'Press Enter or Space to confirm, any other key to cancel.';

    const row = document.createElement('div');
    row.className = 'confirm-actions';

    this.btnCancel = document.createElement('button');
    this.btnCancel.type = 'button';
    this.btnCancel.textContent = 'Cancel';

    this.btnConfirm = document.createElement('button');
    this.btnConfirm.type = 'button';
    this.btnConfirm.className = 'danger-btn';
    this.btnConfirm.textContent = 'Delete';

    row.append(this.btnCancel, this.btnConfirm);
    this.box.append(this.titleEl, this.msgEl, this.hintEl, row);
    this.backdrop.appendChild(this.box);
    document.body.appendChild(this.backdrop);

    this.btnCancel.addEventListener('click', () => this._finish(false));
    this.btnConfirm.addEventListener('click', () => this._finish(true));
    this.backdrop.addEventListener('pointerdown', (e) => {
      if (e.target === this.backdrop) this._finish(false);
    });

    this._onKey = (e) => {
      if (!this.isOpen) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Enter' || e.code === 'Space') {
        this._finish(true);
      } else {
        this._finish(false);
      }
    };
  }

  // Open the confirmation modal and resolve true only on explicit confirmation.
  ask({ title = 'Confirm Delete', message = 'Are you sure?', confirmLabel = 'Delete' }) {
    if (this.isOpen) this._finish(false);
    this.titleEl.textContent = title;
    this.msgEl.textContent = message;
    this.btnConfirm.textContent = confirmLabel;
    this.isOpen = true;
    this.backdrop.classList.remove('hidden');
    window.addEventListener('keydown', this._onKey, true);
    return new Promise((resolve) => {
      this._resolve = resolve;
    });
  }

  // Close the modal and settle the pending promise cleanly.
  _finish(confirmed) {
    if (!this.isOpen) return;
    this.isOpen = false;
    this.backdrop.classList.add('hidden');
    window.removeEventListener('keydown', this._onKey, true);
    const done = this._resolve;
    this._resolve = null;
    if (done) done(confirmed);
  }
}
