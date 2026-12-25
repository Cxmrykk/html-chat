/**
 * One dismissible message over the page, for trouble the user must hear about
 * but did not just cause. A new notice replaces the one showing.
 */

let current = null;

export function showNotice(text) {
  current?.remove();

  const notice = document.createElement('div');
  notice.className = 'notice';
  notice.setAttribute('role', 'alert');

  const label = document.createElement('span');
  label.textContent = text;

  const close = document.createElement('button');
  close.type = 'button';
  close.textContent = 'Dismiss';
  close.addEventListener('click', () => {
    notice.remove();
    if (current === notice) current = null;
  });

  notice.append(label, close);
  document.body.appendChild(notice);
  current = notice;
}
