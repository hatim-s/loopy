import { reflectRule } from "../shared/reflect-method.mjs";

export const noReflectApplyRule = reflectRule("apply", {
  description: "Disallow Reflect.apply; call typed functions directly or model dynamic dispatch behind an interface.",
  messageId: "reflectApply",
  message: "Replace `Reflect.apply` with a typed function call. Model dynamic dispatch behind a named interface."
});
