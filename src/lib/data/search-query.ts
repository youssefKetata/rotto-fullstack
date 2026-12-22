import "server-only";

import type postgres from "postgres";
import type {
  SearchCriteria,
  SearchEducation,
  SearchExperience,
  SearchFilters,
  SearchLocation,
} from "@/lib/search/schema";

type Sql = postgres.ISql;
type Fragment = postgres.Fragment;

function combine(sql: Sql, clauses: Fragment[], operator: "and" | "or") {
  if (!clauses.length) return operator === "and" ? sql`true` : sql`false`;
  return clauses
    .slice(1)
    .reduce(
      (result, clause) =>
        operator === "and"
          ? sql`(${result} and ${clause})`
          : sql`(${result} or ${clause})`,
      clauses[0],
    );
}

function locations(sql: Sql, values: SearchLocation[]) {
  return combine(
    sql,
    values.map((location) => {
      const clauses: Fragment[] = [];
      if (location.city)
        clauses.push(
          sql`lower(candidate.city) = ${location.city.toLowerCase()}`,
        );
      if (location.state)
        clauses.push(
          sql`lower(candidate.state) = ${location.state.toLowerCase()}`,
        );
      if (location.country)
        clauses.push(
          sql`lower(candidate.country) = ${location.country.toLowerCase()}`,
        );
      return clauses.length ? combine(sql, clauses, "and") : sql`false`;
    }),
    "or",
  );
}

function lowercaseArray(sql: Sql, values: string[]) {
  return sql.array(values.map((item) => item.toLowerCase()));
}

function textMatch(sql: Sql, column: Fragment, values: string[]) {
  return sql`${column} = any(${lowercaseArray(sql, values)}::text[])`;
}

// All conditions in one experience entry must match the same job.
function matchesExperience(sql: Sql, condition: SearchExperience) {
  const clauses = [sql`experience.candidate_id = candidate.id`];
  if (condition.scope === "current")
    clauses.push(sql`experience.end_year is null`);
  if (condition.scope === "past")
    clauses.push(sql`experience.end_year is not null`);
  if (condition.companyTypes)
    clauses.push(
      textMatch(sql, sql`experience.company_type`, condition.companyTypes),
    );
  if (condition.companies)
    clauses.push(
      textMatch(sql, sql`lower(experience.company_name)`, condition.companies),
    );
  if (condition.titles)
    clauses.push(
      textMatch(sql, sql`lower(experience.title)`, condition.titles),
    );

  const match = sql`exists (
    select 1 from public.candidate_experiences as experience
    where ${combine(sql, clauses, "and")}
  )`;
  return condition.exclude ? sql`not (${match})` : match;
}

function matchesEducation(sql: Sql, condition: SearchEducation) {
  const clauses = [sql`education.candidate_id = candidate.id`];
  if (condition.degrees)
    clauses.push(
      textMatch(sql, sql`lower(education.degree)`, condition.degrees),
    );
  if (condition.schools)
    clauses.push(
      textMatch(sql, sql`lower(education.school)`, condition.schools),
    );
  if (condition.fields)
    clauses.push(textMatch(sql, sql`lower(education.field)`, condition.fields));
  if (condition.minGraduationYear !== undefined)
    clauses.push(
      sql`education.graduation_year >= ${condition.minGraduationYear}`,
    );
  if (condition.maxGraduationYear !== undefined)
    clauses.push(
      sql`education.graduation_year <= ${condition.maxGraduationYear}`,
    );

  const match = sql`exists (
    select 1 from public.candidate_education as education
    where ${combine(sql, clauses, "and")}
  )`;
  return condition.exclude ? sql`not (${match})` : match;
}

function matchesCriteria(sql: Sql, value: SearchCriteria): Fragment {
  const clauses: Fragment[] = [];
  const role = sql`lower(candidate.role)`;
  const seniority = sql`candidate.seniority`;
  if (value.roles) clauses.push(textMatch(sql, role, value.roles));
  if (value.excludeRoles)
    clauses.push(sql`not (${textMatch(sql, role, value.excludeRoles)})`);
  if (value.seniorities)
    clauses.push(textMatch(sql, seniority, value.seniorities));
  if (value.excludeSeniorities)
    clauses.push(
      sql`not (${textMatch(sql, seniority, value.excludeSeniorities)})`,
    );

  if (value.minYears !== undefined)
    clauses.push(sql`candidate.years_experience >= ${value.minYears}`);
  if (value.maxYears !== undefined)
    clauses.push(sql`candidate.years_experience <= ${value.maxYears}`);
  if (value.openToWork !== undefined)
    clauses.push(sql`candidate.open_to_work = ${value.openToWork}`);

  const skills = sql`array(select lower(skill) from unnest(candidate.skills) as skill)`;
  if (value.skillsAll)
    clauses.push(
      sql`${skills} @> ${lowercaseArray(sql, value.skillsAll)}::text[]`,
    );
  if (value.skillsAny)
    clauses.push(
      sql`${skills} && ${lowercaseArray(sql, value.skillsAny)}::text[]`,
    );
  if (value.skillsNone)
    clauses.push(
      sql`not (${skills} && ${lowercaseArray(sql, value.skillsNone)}::text[])`,
    );

  if (value.locations) clauses.push(locations(sql, value.locations));
  if (value.excludeLocations)
    clauses.push(sql`not (${locations(sql, value.excludeLocations)})`);

  for (const condition of value.experience ?? []) {
    clauses.push(matchesExperience(sql, condition));
  }
  for (const condition of value.education ?? []) {
    clauses.push(matchesEducation(sql, condition));
  }

  return clauses.length ? combine(sql, clauses, "and") : sql`false`;
}

export function matchingCandidates(sql: Sql, filters: SearchFilters) {
  const hasRequiredIssue = filters.issues.some((issue) => issue.required);
  const predicate = hasRequiredIssue
    ? sql`false`
    : combine(
        sql,
        filters.anyOf.map((branch) => matchesCriteria(sql, branch)),
        "or",
      );

  const score = filters.preferred.reduce(
    (total, preference) =>
      sql`(${total} + case when ${matchesCriteria(sql, preference)} then 1 else 0 end)`,
    sql`0`,
  );

  return sql<
    { id: string; years_experience: number; preference_score: number }[]
  >`
    select candidate.id, candidate.years_experience, ${score}::integer as preference_score
    from public.candidates as candidate where ${predicate}`;
}
