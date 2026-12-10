// Shown while the desktop shell starts (or reuses) the backend. Once the backend is ready the
// shell navigates this window to the backend's own URL, so this page only has to report errors.
const { invoke } = window.__TAURI__.core

const status = document.getElementById('status')
const error = document.getElementById('error')
const retry = document.getElementById('retry')

async function poll() {
  let s
  try {
    s = await invoke('backend_status')
  } catch (e) {
    s = { state: 'error', message: String(e) }
  }
  if (s.state === 'error') {
    status.textContent = 'The backend could not start.'
    status.className = 'error'
    error.textContent = s.message
    error.hidden = false
    retry.hidden = false
    return
  }
  // starting, or ready and about to navigate away
  setTimeout(poll, 200)
}

retry.addEventListener('click', async () => {
  status.textContent = 'Starting the backend…'
  status.className = ''
  error.hidden = true
  retry.hidden = true
  await invoke('retry_backend')
  poll()
})

poll()
