import { reflectRule } from "../shared/reflect-method.mjs";

export const noReflectGetRule = reflectRule("get", {
  description: "Disallow Reflect.get; use typed property access or parse dynamic input into a domain type.",
  messageId: "reflectGet",
  message: "Replace `Reflect.get` with typed property access. Parse dynamic input into a named domain type before reading it."
});
