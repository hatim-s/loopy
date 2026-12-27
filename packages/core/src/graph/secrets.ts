import { Schema } from "effect";
import { struct } from "../codec";
import { environmentNameSchema } from "../names";
import { isString } from "../validation";

/** A plain name injects the stored secret as an environment variable of the same name. */
export const secretDeclarationSchema = Schema.Union([
  Schema.String,
  struct({ env: environmentNameSchema, secret: Schema.String }),
]);

export type SecretDeclaration = Schema.Schema.Type<typeof secretDeclarationSchema>;

export type SecretBinding = Exclude<SecretDeclaration, string>;

/** Where a declared secret comes from in the vault and which variable a step reads it from. */
export function secretBinding(declaration: SecretDeclaration): SecretBinding {
  return isString(declaration) ? { env: declaration, secret: declaration } : declaration;
}
