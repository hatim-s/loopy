import { RuleTester } from "./runtime.mjs";
import { noModuleMockingRule } from "../rules/no-module-mocking.mjs";
const tester = new RuleTester();
const error = { messageId: "moduleMock" };
tester.run("anti-slop/no-module-mocking", noModuleMockingRule, {
  valid: [
    "import { mock, vi } from 'bun:test'; mock(() => 1); vi.spyOn(store, 'save');",
    "import { mock } from './helpers'; mock.module('./store');",
    "const store = new InMemoryUserStore();",
    "vi.spyOn(store, 'save');",
    "const vi = { mock() {} }; vi.mock();",
    "function test(jest: { mock(): void }) { jest.mock(); }",
    "import { vi as localVi } from './helpers'; localVi.mock('./module');"
  ],
  invalid: [
    { code: "import { mock as api } from 'bun:test'; api.module('./store', () => ({}));", errors: [error] },
    { code: "import * as test from 'bun:test'; test.vi['mock']('./store');", errors: [error] },
    { code: "import { jest } from 'bun:test'; jest.mock('./store');", errors: [error] },
    { code: "vi.mock('./user-store');", errors: [error] },
    { code: "jest.mock('./user-store');", errors: [error] },
    { code: "vi['doMock']('./user-store');", errors: [error] },
    { code: "jest.unstable_mockModule('./user-store');", errors: [error] },
    { code: "import { vi } from 'vitest'; vi.mock('./user-store');", errors: [error] },
    { code: "import { vi as testApi } from 'vitest'; testApi.mock('./user-store');", errors: [error] },
    {
      code: "import { jest } from '@jest/globals'; jest.mock('./user-store');",
      errors: [error]
    }
  ]
});
