# Sourced by the pkg scripts. Installer runs them as root, so "the user" is whoever is logged in
# at the console: their home holds the development copies and the Ableton User Library.

# Prints the console user's short name. Fails at the login window (root) or with no session.
console_user() {
  _user=$(/usr/bin/stat -f%Su /dev/console 2>/dev/null) || return 1
  [ -n "$_user" ] && [ "$_user" != root ] || return 1
  echo "$_user"
}

# Prints the home folder of user $1, as Directory Services records it.
user_home() {
  /usr/bin/dscl -plist . -read "/Users/$1" NFSHomeDirectory 2>/dev/null |
    /usr/bin/xmllint --xpath 'string(/plist/dict/array/string[1])' - 2>/dev/null
}

# Prints the console user's home, or nothing when there is no console user.
console_home() {
  _user=$(console_user) && user_home "$_user"
}
