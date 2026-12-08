import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import { initTransport } from './api/client'
import App from './app/App'
import { installChunkReload } from './app/chunkReload'

installChunkReload()

void initTransport().then(() => {
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  )
})
