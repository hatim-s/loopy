import { fail, loopy } from "@hatimcodes/loopy";

export default loopy("acceptance-failure", {
  input: {},
  run: () => fail("acceptance terminal failure"),
});
