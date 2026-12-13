import { ApidError, ERROR_CODES } from "./errors.ts";
import type { JsonSchema } from "./types.ts";

export interface ValidationIssue {
  path: string;
  message: string;
}

function checkValue(
  value: unknown,
  schema: JsonSchema,
  path: string,
  issues: ValidationIssue[],
): void {
  if (schema.enum && !schema.enum.some((item) => Object.is(item, value))) {
    issues.push({ path, message: `must be one of ${JSON.stringify(schema.enum)}` });
    return;
  }

  if (schema.type) {
    switch (schema.type) {
      case "null":
        if (value !== null) issues.push({ path, message: "must be null" });
        return;
      case "boolean":
        if (typeof value !== "boolean") issues.push({ path, message: "must be boolean" });
        return;
      case "number":
        if (typeof value !== "number" || Number.isNaN(value)) {
          issues.push({ path, message: "must be number" });
          return;
        }
        break;
      case "integer":
        if (typeof value !== "number" || !Number.isInteger(value)) {
          issues.push({ path, message: "must be integer" });
          return;
        }
        break;
      case "string":
        if (typeof value !== "string") {
          issues.push({ path, message: "must be string" });
          return;
        }
        break;
      case "array":
        if (!Array.isArray(value)) {
          issues.push({ path, message: "must be array" });
          return;
        }
        break;
      case "object":
        if (typeof value !== "object" || value === null || Array.isArray(value)) {
          issues.push({ path, message: "must be object" });
          return;
        }
        break;
    }
  }

  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      issues.push({ path, message: `length must be >= ${schema.minLength}` });
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      issues.push({ path, message: `length must be <= ${schema.maxLength}` });
    }
    if (schema.pattern !== undefined) {
      const re = new RegExp(schema.pattern);
      if (!re.test(value)) {
        issues.push({ path, message: `must match pattern ${schema.pattern}` });
      }
    }
  }

  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) {
      issues.push({ path, message: `must be >= ${schema.minimum}` });
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      issues.push({ path, message: `must be <= ${schema.maximum}` });
    }
  }

  if (Array.isArray(value)) {
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      issues.push({ path, message: `items count must be <= ${schema.maxItems}` });
    }
    if (schema.items) {
      value.forEach((item, idx) => {
        checkValue(item, schema.items!, `${path}[${idx}]`, issues);
      });
    }
  }

  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    if (schema.required) {
      for (const reqKey of schema.required) {
        if (!Object.hasOwn(obj, reqKey) || obj[reqKey] === undefined) {
          issues.push({ path: `${path}.${reqKey}`, message: "is required" });
        }
      }
    }
    const allowedProps = schema.properties ?? {};
    for (const [k, v] of Object.entries(obj)) {
      if (Object.hasOwn(allowedProps, k)) {
        checkValue(v, allowedProps[k], `${path}.${k}`, issues);
      } else if (schema.additionalProperties === false) {
        issues.push({ path: `${path}.${k}`, message: "additional property is not allowed" });
      }
    }
  }
}

export function validateAgainstSchema(
  value: unknown,
  schema: JsonSchema,
  maxBytes?: number,
  label = "payload",
): void {
  const serialized = JSON.stringify(value ?? null);
  const byteLength = Buffer.byteLength(serialized, "utf8");
  if (maxBytes !== undefined && byteLength > maxBytes) {
    throw new ApidError(
      ERROR_CODES.ERR_SCHEMA_VALIDATION_FAILED,
      `${label} exceeds max byte limit (${byteLength} > ${maxBytes})`,
      400,
      { byteLength, maxBytes },
    );
  }
  const issues: ValidationIssue[] = [];
  checkValue(value, schema, "$", issues);
  if (issues.length > 0) {
    throw new ApidError(
      ERROR_CODES.ERR_SCHEMA_VALIDATION_FAILED,
      `${label} schema validation failed: ${issues.map((i) => `${i.path} ${i.message}`).join("; ")}`,
      400,
      { issues },
    );
  }
}
