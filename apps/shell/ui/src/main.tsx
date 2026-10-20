import { StrictMode, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { shellFixture } from './fixtures/shell'
import './index.css'
import { Shell } from './panels/Shell'

function App() {
  const [theme, setTheme] = useState<'light' | 'dark'>('light')
  return <Shell fixture={shellFixture} theme={theme} onThemeChange={setTheme} />
}

const root = document.getElementById('root')
if (!root) throw new Error('root element missing')
createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
