import { createFileRoute } from '@tanstack/react-router'
import { WrappedPage } from '../wrapped/WrappedPage'

export const Route = createFileRoute('/wrapped')({
  component: WrappedPage,
})
