/** Local tests provide their own fixture credentials. */
for (const key of Object.keys(process.env)) {
  if (/(?:^|_)(?:API_KEY|TOKEN|PASSWORD|SECRET|ACCESS_KEY_ID|SECRET_ACCESS_KEY|CREDENTIALS)$/i.test(key)) {
    Reflect.deleteProperty(process.env, key)
  }
}
