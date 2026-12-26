import type { WrappedTitle } from './report'
import { useGT } from './gt'

export function useWrappedTitle(title: WrappedTitle): string {
  const gt = useGT()
  switch (title) {
    case 'airTrafficController':
      return gt`Air Traffic Controller`
    case 'middleManager':
      return gt`Middle Manager`
    case 'absenteeBoss':
      return gt`Absentee Boss`
    case 'speedrunner':
      return gt`Sprinter`
    case 'nightShift':
      return gt`Night Shift`
    case 'openingShift':
      return gt`Opening Shift`
    case 'weekendWarrior':
      return gt`Weekend Shift`
    case 'freeAgent':
      return gt`Free Agent`
    case 'regular':
      return gt`Regular`
  }
}
