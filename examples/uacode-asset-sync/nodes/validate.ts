import { validateRequest } from "../request";

export default function validate({ input }: { input: unknown }) {
  return validateRequest(input);
}
