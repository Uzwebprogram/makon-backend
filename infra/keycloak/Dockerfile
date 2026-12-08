# Keycloak for the admin panel only (realm makon-staff). Clients of the mini-app never touch Keycloak.
FROM quay.io/keycloak/keycloak:26.4.2 AS build
ENV KC_DB=postgres KC_HEALTH_ENABLED=true KC_METRICS_ENABLED=true
RUN /opt/keycloak/bin/kc.sh build

FROM quay.io/keycloak/keycloak:26.4.2
COPY --from=build /opt/keycloak/ /opt/keycloak/
COPY realms/ /opt/keycloak/data/import/
ENTRYPOINT ["/opt/keycloak/bin/kc.sh"]
CMD ["start", "--optimized", "--import-realm"]
