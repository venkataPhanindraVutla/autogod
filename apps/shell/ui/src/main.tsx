import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import './index.css'
import { createTauriBridge } from './ipc/tauriBridge'

const root = document.getElementById('root')
if (!root) throw new Error('root element missing')
const reactRoot = createRoot(root)

// `import.meta.env.DEV` is false in a production build, so the dev branch (and the fixtures behind it) is
// dropped from the bundle. ?mock=1 renders the fixture shell without a daemon.
if (import.meta.env.DEV && new URLSearchParams(window.location.search).get('mock') === '1') {
  void import('./dev/MockApp').then(({ MockApp }) =>
    reactRoot.render(
      <StrictMode>
        <MockApp />
      </StrictMode>,
    ),
  )
} else {
  reactRoot.render(
    <StrictMode>
      <App bridge={createTauriBridge()} />
    </StrictMode>,
  )
}
