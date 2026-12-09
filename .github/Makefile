profile ?= default

encrypt:
	AWS_PROFILE=$(profile) find config -type f -name '*.env' -print -exec sops -e -i {} \;

decrypt:
	AWS_PROFILE=$(profile) find config -type f -name '*.env' -print -exec sops -d -i {} \;
