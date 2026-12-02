export const ATLAS_ID_RE = /^[A-Za-z0-9_-]+$/

export const categories = ['blue', 'sage', 'plum', 'gold', 'terra'] as const

export const icons = [
  'book',
  'atom',
  'layers',
  'branch',
  'target',
  'spark',
  'flask',
  'check',
  'alert',
  'formula',
  'link',
  'grid',
  'idea',
  'arrows',
] as const

export type Category = (typeof categories)[number]
export type Icon = (typeof icons)[number]

export const GUIDE_TOPICS = ['create', 'edit', 'plots'] as const
export type GuideTopic = (typeof GUIDE_TOPICS)[number]

/**
 * 单一创作策略与质量检测阈值真相源，由 `map-quality.ts` 的软告警与离线体检共用，
 * 避免两套阈值互相漂移。
 */
export const AUTHORING_THRESHOLDS = {
  viewNodeSoftMax: 20,
  viewSiftingDegradeAbove: 25,
  shallowSubgraphMaxNodes: 2,
  groupHealthyMinNodes: 2,
  groupHealthyMaxNodes: 6,
  groupNodeExtremeMin: 8,
  singleCardGroupsExtremeMin: 3,
  ungroupedExtremeMin: 6,
  zeroEdgeMinNodes: 5,
  spaghettiMinNodes: 4,
  spaghettiMaxEdgeRatio: 2.2,
  nodeDegreeExtremeMin: 6,
  edgeLabelMaxVisualWidth: 7,
  cardTitleMaxVisualWidth: 16,
  cardSummaryMaxVisualWidth: 75,
  groupSummaryRangeMax: 50,
  nonMonochromeMinCategories: 2,
  nonMonochromeMaxCategories: 4,
} as const
