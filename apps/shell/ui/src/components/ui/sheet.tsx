/**
 * The sheet keeps its content in the document instead of a portal.
 * renderToStaticMarkup would otherwise drop the target list, and a mock
 * confirm that hides its targets is the failure this panel exists to avoid.
 */
import * as Dialog from '@radix-ui/react-dialog'
import type { ComponentProps, ReactNode } from 'react'
import { cn } from '../../lib/utils'

/** Modal by default: focus is trapped inside and everything behind it is hidden from assistive technology. */
export function Sheet({ children, ...props }: ComponentProps<typeof Dialog.Root>) {
  return <Dialog.Root {...props}>{children}</Dialog.Root>
}

export function SheetContent({ className, children, ...props }: ComponentProps<typeof Dialog.Content>) {
  return (
    <>
      <Dialog.Overlay className="fixed inset-0 z-40 bg-foreground/30" />
      <Dialog.Content
        data-slot="sheet-content"
        className={cn(
          'fixed top-1/2 left-1/2 z-50 max-h-[85vh] w-[min(36rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 overflow-auto rounded-xl border border-border bg-card p-4 text-card-foreground shadow-sm',
          className,
        )}
        {...props}
      >
        {children}
      </Dialog.Content>
    </>
  )
}

export function SheetHeader({ className, ...props }: ComponentProps<'div'>) {
  return <div className={cn('mb-3 flex flex-col gap-1', className)} {...props} />
}

export function SheetTitle({ className, ...props }: ComponentProps<typeof Dialog.Title>) {
  return <Dialog.Title className={cn('text-base font-semibold', className)} {...props} />
}

export function SheetDescription({ className, ...props }: ComponentProps<typeof Dialog.Description>) {
  return <Dialog.Description className={cn('text-sm text-muted-foreground', className)} {...props} />
}

export function SheetFooter({ children }: { children: ReactNode }) {
  return <div className="mt-4 flex justify-end gap-2">{children}</div>
}
