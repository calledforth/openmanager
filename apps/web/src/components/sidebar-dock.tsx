import { useNavigate } from '@tanstack/react-router'
import { GearSixIcon, GiftIcon, GitPullRequestIcon } from '@phosphor-icons/react'
import { useSidebar } from '@openmanager/app-core/components/fluid/ui/sidebar'
import { SidebarIconButton } from '@openmanager/app-core/components/sidebar/SidebarIconButton'
import { UsageDockButton } from '@openmanager/app-core/components/usage/UsageLimits'
import { useEnvironmentClientOptional } from '@openmanager/app-core/providers/environment-client'
import { isPullRequestListPath } from '../lib/pull-request-paths'

/**
 * The sidebar's footer: the shell's own pages as icons straight on the rail.
 * Usage is a live pie of whatever runs out first, with every limit on hover.
 */
export function SidebarDock({ pathname }: { pathname: string }) {
  const navigate = useNavigate()
  // On a phone the sidebar is a sheet over the page; going somewhere closes it.
  const { isMobile, setOpenMobile } = useSidebar()
  const go = (to: '/usage' | '/settings' | '/pull-requests' | '/wrapped') => {
    if (isMobile) setOpenMobile(false)
    void navigate({ to })
  }
  // Usage and pull requests are the open environment's. With none open (its
  // token refused, or offline with nothing kept) the sidebar still lists the
  // others, and the dock offers what needs no environment.
  const open = useEnvironmentClientOptional() !== null
  return (
    <nav aria-label="Primary" className="flex items-center gap-0.5">
      <SidebarIconButton
        label="Settings"
        active={pathname === '/settings'}
        onClick={() => go('/settings')}
      >
        <GearSixIcon size={24} aria-hidden />
      </SidebarIconButton>
      {open ? (
        <>
          <UsageDockButton active={pathname === '/usage'} onOpenPage={() => go('/usage')} />
          <SidebarIconButton
            label="Pull requests"
            active={isPullRequestListPath(pathname)}
            onClick={() => go('/pull-requests')}
          >
            <GitPullRequestIcon size={24} aria-hidden />
          </SidebarIconButton>
          <SidebarIconButton
            label="Wrapped 2026"
            active={pathname === '/wrapped'}
            onClick={() => go('/wrapped')}
          >
            <GiftIcon size={24} aria-hidden />
          </SidebarIconButton>
        </>
      ) : null}
    </nav>
  )
}
