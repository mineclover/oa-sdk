// @md.domain id=character-bible name="Character Bible & Relationship Continuity Profile" version=1.0.0 owner="narrative/character-bible-ops" sourceLabel="oa-sdk/examples/authoring-oa-sdk/character-bible/schemas" canonicalArtifacts="examples/authoring-oa-sdk/character-bible/schemas" defaultSchemaId=char-profile consumerProfile=authoring updatedAt="2026-12-10T00:00:00.000Z" tags="character-bible,narrative,md-meta,tsp-ssot" description="TypeSpec (.tsp) SSOT-derived Character Profiles and Relationship Edges with Axis A prose ownership and section-ref integrity." purpose="등장인물 프로필(char-profile)과 인물 간 관계 간선(char-relation)을 단일 TypeSpec SSOT에서 컴파일하고, spec-platform meta check로 깨진 인물 참조(dangling section-ref)와 Axis A 위반을 차단합니다."
// TypeSpec (`.tsp`) Single-Source-of-Truth Domain Contract for `character-bible`.
// Pure data-model contracts (zero @service/@route). Compiled via `oa-authoring tsp compile`.

/** Narrative structural role of a character in the story arc. */
alias CharacterRole =
  | "protagonist"
  | "deuteragonist"
  | "antagonist"
  | "mentor"
  | "supporting";

/** Document lifecycle status for Character Bible entities. */
alias CharacterStatus = "draft" | "review" | "active" | "archived";

/** Semantic relationship classification between two characters. */
alias RelationKind = "ally" | "rival" | "mentor-student" | "family" | "betrayal";

/** Narrative dramatic tension level on a relationship edge. */
alias TensionLevel = "low" | "medium" | "high" | "critical";

@doc("Document-level YAML frontmatter inherited by Character Bible sections")
model CharacterBibleFrontmatter {
  // @md.field column="Story Arc" role=category
  @doc("Story arc or season identifier (e.g. 'act-1-eclipse')")
  @minLength(1)
  storyArc: string;

  // @md.field column="Default Schema" role=category
  @doc("Default section recipe ID applied when YAML blocks omit schema=<id>")
  defaultSectionSchema?: string;

  // @md.field column="Owner" role=category
  @doc("Owning narrative designer or writing lead")
  @minLength(1)
  owner: string;
}

// @md.recipe id=char-profile name="Character Profile Recipe" version=1.0.0 frontmatter=CharacterBibleFrontmatter
// @md.purpose 등장인물의 정체성·역할·소속·핵심 동기를 TypeSpec SSOT에서 파생한 md-meta 스키마 레시피로 고정하고 관계 간선의 참조 무결성을 보장합니다.
// @md.whenToUse 새로운 인물 설정 카드를 작성하거나 캐릭터 상태·특성을 관리할 때 사용합니다.
// @md.canonicalId https://spec-platform.org/schemas/md-meta-recipes/char-profile.v1.json
// @md.tags character-bible, narrative, character, tsp-ssot
// @md.discriminators id, displayName, role
// @md.filePatterns *cast*.md, *character*.md, *char-profile*.md
// @md.guideline Frontmatter에 storyArc, defaultSectionSchema: char-profile, owner를 선언하세요.
// @md.guideline 각 인물은 ### CHAR-<NAME> 아래 yaml meta schema=char-profile 블록으로 작성하세요.
// @md.guideline #### 성격 및 동기(personalityMotivation)는 Layer 1.5 산문 헤딩 소유이므로 YAML 안에 personalityMotivation을 직접 쓰지 마세요.
// @md.prose id=personalityMotivation labels="성격 및 동기|Personality & Motivation" column="Personality & Motivation" format=text required=true writable=true description="Character core personality, internal conflict, and driving motivation collected from heading"
// @md.connectivity identityUniqueness=workspace sectionRefPolicy=error resourcePathPolicy=warn proseLinkSync=off
@doc("Declares canonical character identities, roles, archetypes, factions, traits, and Axis A personality/motivation prose.")
model CharacterProfile {
  // @md.field column="Character ID" role=identity
  @doc("Immutable character identity (e.g. CHAR-SERA)")
  @pattern("^CHAR-[A-Z0-9-]+$")
  id: string;

  // @md.field column="Display Name" role=category
  @doc("Display name shown in scripts and relationship graphs")
  @minLength(1)
  displayName: string;

  // @md.field column="Role" role=category
  @doc("Narrative functional role")
  role: CharacterRole;

  // @md.field column="Archetype" role=category
  @doc("Classic character archetype label (e.g. Reluctant Strategist)")
  @minLength(1)
  archetype: string;

  // @md.field column="Faction" role=category
  @doc("Primary affiliation or faction")
  @minLength(1)
  faction: string;

  // @md.field column="Status" role=status writable=true
  @doc("Lifecycle status")
  status: CharacterStatus;

  // @md.field column="Traits" role=category
  @doc("Notable signature traits")
  traits?: string[];
}

// @md.recipe id=char-relation name="Character Relationship Recipe" version=1.0.0 frontmatter=CharacterBibleFrontmatter graphRole=root-observer
// @md.purpose 인물 간 관계 간선(fromCharacter → toCharacter)을 section-ref로 검증해 존재하지 않는 인물 참조(dangling ref)를 차단합니다.
// @md.whenToUse 두 캐릭터 간의 동맹·라이벌·사제·배신 관계를 정의하고 관계 서사를 작성할 때 사용합니다.
// @md.canonicalId https://spec-platform.org/schemas/md-meta-recipes/char-relation.v1.json
// @md.tags character-bible, relationship, section-ref, tsp-ssot
// @md.discriminators id, fromCharacter, toCharacter, relationKind
// @md.filePatterns *relation*.md, *edge*.md
// @md.guideline fromCharacter와 toCharacter는 반드시 실존 CHAR-* ID(char-profile)를 참조해야 합니다.
// @md.guideline #### 관계 서사(relationNarrative)는 Layer 1.5 산문 헤딩 소유이므로 YAML 안에 relationNarrative를 직접 쓰지 마세요.
// @md.prose id=relationNarrative labels="관계 서사|Relation Narrative" column="Relation Narrative" format=text required=true writable=true description="Narrative arc explaining the origin and evolution of the relationship"
// @md.connectivity identityUniqueness=workspace sectionRefPolicy=error resourcePathPolicy=warn proseLinkSync=off
@doc("Declares directed relationship edges between grounded CharacterProfile entities with narrative tension and Axis A story prose.")
model CharacterRelationship {
  // @md.field column="Relation ID" role=identity
  @doc("Immutable relationship identity (e.g. REL-SERA-KAEL)")
  @pattern("^REL-[A-Z0-9-]+$")
  id: string;

  // @md.field column="From Character" role=section-ref refKind=section targetSchemas=char-profile
  @doc("Source character identity (section-ref -> char-profile)")
  @pattern("^CHAR-[A-Z0-9-]+$")
  fromCharacter: string;

  // @md.field column="To Character" role=section-ref refKind=section targetSchemas=char-profile
  @doc("Target character identity (section-ref -> char-profile)")
  @pattern("^CHAR-[A-Z0-9-]+$")
  toCharacter: string;

  // @md.field column="Relation Kind" role=category
  @doc("Semantic relationship kind")
  relationKind: RelationKind;

  // @md.field column="Tension" role=category
  @doc("Current narrative tension intensity")
  tension: TensionLevel;

  // @md.field column="Status" role=status writable=true
  @doc("Lifecycle status")
  status: CharacterStatus;
}
