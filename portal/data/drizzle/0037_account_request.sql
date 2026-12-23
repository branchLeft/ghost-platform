CREATE TABLE "portal"."account_request" (
	"address" text PRIMARY KEY NOT NULL,
	"given_name" text NOT NULL,
	"family_name" text NOT NULL,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "account_request_address_shape" CHECK ("portal"."account_request"."address" = lower("portal"."account_request"."address") AND char_length("portal"."account_request"."address") <= 254 AND "portal"."account_request"."address" ~ '^[^@[:space:]]+@[^@[:space:]]+[.][^@[:space:]]+$'),
	CONSTRAINT "account_request_given_name_length" CHECK (char_length("portal"."account_request"."given_name") BETWEEN 1 AND 100),
	CONSTRAINT "account_request_family_name_length" CHECK (char_length("portal"."account_request"."family_name") BETWEEN 1 AND 100)
);
