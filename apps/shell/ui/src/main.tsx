import { StrictMode, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { createMockIpc, shellFixture } from './fixtures/shell'
import './index.css'
import { Shell } from './panels/Shell'

const ipc = createMockIpc()

function App() {
  const [theme, setTheme] = useState<'light' | 'dark'>('light')
  return <Shell fixture={shellFixture} theme={theme} onThemeChange={setTheme} send={ipc.send} />
}

const root = document.getElementById('root')
if (!root) throw new Error('root element missing')
createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
