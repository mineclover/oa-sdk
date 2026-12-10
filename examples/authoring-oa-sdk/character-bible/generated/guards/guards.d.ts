import type { CharacterBibleFrontmatter, CharacterProfile, CharacterRelationship } from '../types.js';

export declare function isCharacterBibleFrontmatter(data: unknown): data is CharacterBibleFrontmatter;
export declare namespace isCharacterBibleFrontmatter {
  let errors: ReadonlyArray<{ readonly instancePath: string; readonly schemaPath: string; readonly keyword: string; readonly params?: Record<string, unknown>; readonly message?: string }> | null | undefined;
}
export declare function validateCharacterBibleFrontmatter(data: unknown): { readonly valid: true; readonly data: CharacterBibleFrontmatter; readonly errors: null } | { readonly valid: false; readonly errors: ReadonlyArray<{ readonly instancePath: string; readonly schemaPath: string; readonly keyword: string; readonly params?: Record<string, unknown>; readonly message?: string }> };
export declare function assertCharacterBibleFrontmatter(data: unknown): asserts data is CharacterBibleFrontmatter;
export declare function isCharacterProfile(data: unknown): data is CharacterProfile;
export declare namespace isCharacterProfile {
  let errors: ReadonlyArray<{ readonly instancePath: string; readonly schemaPath: string; readonly keyword: string; readonly params?: Record<string, unknown>; readonly message?: string }> | null | undefined;
}
export declare function validateCharacterProfile(data: unknown): { readonly valid: true; readonly data: CharacterProfile; readonly errors: null } | { readonly valid: false; readonly errors: ReadonlyArray<{ readonly instancePath: string; readonly schemaPath: string; readonly keyword: string; readonly params?: Record<string, unknown>; readonly message?: string }> };
export declare function assertCharacterProfile(data: unknown): asserts data is CharacterProfile;
export declare function isCharacterRelationship(data: unknown): data is CharacterRelationship;
export declare namespace isCharacterRelationship {
  let errors: ReadonlyArray<{ readonly instancePath: string; readonly schemaPath: string; readonly keyword: string; readonly params?: Record<string, unknown>; readonly message?: string }> | null | undefined;
}
export declare function validateCharacterRelationship(data: unknown): { readonly valid: true; readonly data: CharacterRelationship; readonly errors: null } | { readonly valid: false; readonly errors: ReadonlyArray<{ readonly instancePath: string; readonly schemaPath: string; readonly keyword: string; readonly params?: Record<string, unknown>; readonly message?: string }> };
export declare function assertCharacterRelationship(data: unknown): asserts data is CharacterRelationship;
