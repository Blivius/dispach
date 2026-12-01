export default {
    extends: ["@commitlint/config-conventional"],
    rules: {
        "header-max-length": [2, "always", 150],
        "subject-case": [0],
        "type-enum": [0],
    },
}
