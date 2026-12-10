/** Document-level YAML frontmatter inherited by Character Bible sections */
export type CharacterBibleFrontmatter = {
  /** Default section recipe ID applied when YAML blocks omit schema=<id> */
  defaultSectionSchema?: string
  /**
  * Owning narrative designer or writing lead
  * @minLength 1
  */
  owner: string
  /**
  * Story arc or season identifier (e.g. 'act-1-eclipse')
  * @minLength 1
  */
  storyArc: string
}

/** Declares canonical character identities, roles, archetypes, factions, traits, and Axis A personality/motivation prose. */
export type CharacterProfile = {
  /**
  * Classic character archetype label (e.g. Reluctant Strategist)
  * @minLength 1
  */
  archetype: string
  /**
  * Display name shown in scripts and relationship graphs
  * @minLength 1
  */
  displayName: string
  /**
  * Primary affiliation or faction
  * @minLength 1
  */
  faction: string
  /**
  * Immutable character identity (e.g. CHAR-SERA)
  * @pattern ^CHAR-[A-Z0-9-]+$
  */
  id: string
  /** Narrative functional role */
  role: 'protagonist' | 'deuteragonist' | 'antagonist' | 'mentor' | 'supporting'
  /** Lifecycle status */
  status: 'draft' | 'review' | 'active' | 'archived'
  /** Notable signature traits */
  traits?: string[]
}

/** Declares directed relationship edges between grounded CharacterProfile entities with narrative tension and Axis A story prose. */
export type CharacterRelationship = {
  /**
  * Source character identity (section-ref -> char-profile)
  * @pattern ^CHAR-[A-Z0-9-]+$
  */
  fromCharacter: string
  /**
  * Immutable relationship identity (e.g. REL-SERA-KAEL)
  * @pattern ^REL-[A-Z0-9-]+$
  */
  id: string
  /** Semantic relationship kind */
  relationKind: 'ally' | 'rival' | 'mentor-student' | 'family' | 'betrayal'
  /** Lifecycle status */
  status: 'draft' | 'review' | 'active' | 'archived'
  /** Current narrative tension intensity */
  tension: 'low' | 'medium' | 'high' | 'critical'
  /**
  * Target character identity (section-ref -> char-profile)
  * @pattern ^CHAR-[A-Z0-9-]+$
  */
  toCharacter: string
}

/** Narrative structural role of a character in the story arc. */
export type CharacterRole = 'protagonist' | 'deuteragonist' | 'antagonist' | 'mentor' | 'supporting'

/** Document lifecycle status for Character Bible entities. */
export type CharacterStatus = 'draft' | 'review' | 'active' | 'archived'

/** Semantic relationship classification between two characters. */
export type RelationKind = 'ally' | 'rival' | 'mentor-student' | 'family' | 'betrayal'

/** Narrative dramatic tension level on a relationship edge. */
export type TensionLevel = 'low' | 'medium' | 'high' | 'critical'
